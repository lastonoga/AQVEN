import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { createPlatformReadDb } from "@aqven/db";
import type { Client } from "@libsql/client";
import { loadAqvenConfig } from "../config";
import { withHotImportScope } from "../hot-import";
import { PROBE_DIR_CANDIDATES } from "../journal-read/commands";
import {
	type BodyDescriptor,
	bodyBytes,
	bodyDescriptor,
	envelope,
	storedJson,
} from "../journal-read/dto";
import { JournalCliError, invalidArgument } from "../journal-read/errors";
import {
	combineStepSelector,
	getRunTrace,
	getStep,
	getStepAttemptPayloads,
	getStepAttempts,
	readFullStepBody,
} from "../journal-read/inspection";
import {
	getArtifact,
	getAttempt,
	getAttemptBodies,
	getStoredStabilityReport,
	listSteps,
} from "../journal-read/model";
import { resolveJournalId } from "../journal-read/prefix";
import {
	type ValidateProbeOptions,
	validateProbeDefinition,
} from "../probe-validate";
import { discoverProbes } from "../registry";
import { type ChunkEncoding, extractJsonPath } from "./query";

const ATTEMPT_CONTENT_FIELDS = {
	input: { column: "input_json", json: true },
	prompt: { column: "prompt", json: false },
	messages: { column: "model_messages", json: true },
	raw: { column: "raw_output", json: false },
	parsed: { column: "parsed_output", json: true },
	errorDetails: { column: "error_details_json", json: true },
	usage: { column: "usage_json", json: true },
} as const;

export type AttemptContentField = keyof typeof ATTEMPT_CONTENT_FIELDS;

export interface AttemptContentOptions {
	dbUrl?: string;
	attemptId: string;
	field: AttemptContentField;
	offset: number;
	limit: number;
	encoding?: ChunkEncoding;
	jsonPath?: string;
}

export interface ArtifactContentOptions {
	dbUrl?: string;
	runId: string;
	name: string;
	offset: number;
	limit?: number;
	encoding?: ChunkEncoding;
	jsonPath?: string;
}

export interface StepGetOptions {
	dbUrl?: string;
	cwd?: string;
	step: string;
	runId?: string;
	includeAttempts: boolean;
	previewBytes: number;
}

export type StepContentPart = "input" | "output" | "attempts";

export interface StepContentOptions {
	dbUrl?: string;
	cwd?: string;
	runId?: string;
	step: string;
	part: StepContentPart;
	offset: number;
	limit: number;
	encoding?: ChunkEncoding;
	jsonPath?: string;
}

export interface RunTraceOptions {
	dbUrl?: string;
	runId: string;
	includeAttempts: boolean;
	limit: number;
	offset?: number;
}

export type MatrixContentPart =
	| "full"
	| "report"
	| "goldenReport"
	| "items"
	| "betweenValues";

export interface MatrixContentOptions {
	dbUrl?: string;
	matrixId: string;
	part?: MatrixContentPart;
	byteOffset: number;
	maxBytes: number;
	encoding?: ChunkEncoding;
	jsonPath?: string;
}

export interface ProbeValidateOptions {
	dbUrl?: string;
	probesDir?: string;
	probeId: string;
	checkGoldenSet: boolean;
}

export async function readAttemptContent(options: AttemptContentOptions) {
	return withReadDb(options.dbUrl, async (client) => {
		const attempt = await getAttempt(client, options.attemptId);
		const selector = ATTEMPT_CONTENT_FIELDS[options.field];
		const bodies = await getAttemptBodies(client, attempt.attemptId);
		const value = bodies[selector.column];
		if (value === null || value === undefined) {
			throw new JournalCliError(
				"missing_body",
				`Attempt ${attempt.attemptId} has no ${options.field} body`,
			);
		}
		const targetValue = applyOptionalJsonPath(value, options.jsonPath);
		const bytes = bodyBytes(targetValue);
		const chunk = byteRange(
			bytes,
			options.offset,
			options.limit,
			options.encoding ?? "base64",
		);
		return envelope(
			{
				attemptId: attempt.attemptId,
				field: options.field,
				...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
				body: hashedDescriptor(targetValue, selector.json),
				chunk: chunk.dto,
			},
			chunk.page,
		);
	});
}

export async function readArtifactContent(options: ArtifactContentOptions) {
	if (options.limit === undefined && options.offset !== 0) {
		throw invalidArgument(
			"offset requires an explicit limit for artifact reads",
		);
	}
	return withReadDb(options.dbUrl, async (client) => {
		const artifact = await getArtifact(client, options.runId, options.name);
		const targetValue = applyOptionalJsonPath(artifact.raw, options.jsonPath);
		const bytes = bodyBytes(targetValue);
		const data: Record<string, unknown> = {
			runId: artifact.runId,
			name: artifact.name,
			createdAt: artifact.createdAt,
			...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
			body: hashedDescriptor(targetValue, true),
		};
		if (options.limit === undefined) return envelope(data);
		const chunk = byteRange(
			bytes,
			options.offset,
			options.limit,
			options.encoding ?? "base64",
		);
		data.chunk = chunk.dto;
		return envelope(data, chunk.page);
	});
}

/** Read step inspection metadata, hierarchy, retries, fallbacks, attempts, and bounded body previews. */
export async function readStepInspection(options: StepGetOptions) {
	return withReadDb(options.dbUrl, async (client) => {
		const selector = combineStepSelector(options.step, options.runId);
		const record = await getStep(client, selector);
		const {
			inputRaw,
			outputRaw,
			runProbeId: _runProbeId,
			runProbeHash: _runProbeHash,
			...detail
		} = record;
		const attempts = options.includeAttempts
			? await getStepAttempts(client, record)
			: undefined;
		const inputPreview = previewStepBody(inputRaw, options.previewBytes);
		const outputPreview = previewStepBody(outputRaw, options.previewBytes);
		const startedMs = Date.parse(detail.startedAt);
		const finishedMs = detail.finishedAt
			? Date.parse(detail.finishedAt)
			: Number.NaN;
		const durationMs =
			Number.isFinite(startedMs) && Number.isFinite(finishedMs)
				? Math.max(0, finishedMs - startedMs)
				: null;
		return envelope({
			...detail,
			durationMs,
			...(inputPreview !== undefined ? { inputPreview } : {}),
			...(outputPreview !== undefined ? { outputPreview } : {}),
			...(attempts !== undefined ? { attempts } : {}),
		});
	});
}

/** Read bounded byte ranges of step input, output, or linked attempt payloads. */
export async function readStepContent(options: StepContentOptions) {
	return withReadDb(options.dbUrl, async (client) => {
		const selector = combineStepSelector(options.step, options.runId);
		const record = await getStep(client, selector);
		if (options.part === "attempts") {
			const payloads = await getStepAttemptPayloads(client, record);
			const targetValue = options.jsonPath
				? JSON.stringify(extractJsonPath(payloads, options.jsonPath) ?? null)
				: JSON.stringify(payloads);
			const bytes = Buffer.from(targetValue, "utf8");
			const chunk = byteRange(
				bytes,
				options.offset,
				options.limit,
				options.encoding ?? "base64",
			);
			return envelope(
				{
					stepRowId: record.stepRowId,
					runId: record.runId,
					stepId: record.stepId,
					part: options.part,
					...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
					attemptCount: payloads.length,
					body: hashedDescriptor(targetValue, true),
					chunk: chunk.dto,
				},
				chunk.page,
			);
		}
		const raw = options.part === "input" ? record.inputRaw : record.outputRaw;
		const fullBody = await readFullStepBody(
			record.stepRowId,
			raw,
			record.runProbeId,
			options.cwd,
		);
		const targetValue = applyOptionalJsonPath(fullBody, options.jsonPath);
		const bytes = bodyBytes(targetValue);
		const chunk = byteRange(
			bytes,
			options.offset,
			options.limit,
			options.encoding ?? "base64",
		);
		return envelope(
			{
				stepRowId: record.stepRowId,
				runId: record.runId,
				stepId: record.stepId,
				part: options.part,
				...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
				body: hashedDescriptor(targetValue, true),
				chunk: chunk.dto,
			},
			chunk.page,
		);
	});
}

/** Read hierarchical run execution trace with step tree, retries, fallbacks, costs, and errors. */
export async function readRunTrace(options: RunTraceOptions) {
	return withReadDb(options.dbUrl, async (client) => {
		const offset = options.offset ?? 0;
		const trace = await getRunTrace(client, options.runId, {
			includeAttempts: options.includeAttempts,
			stepLimit: options.limit,
			stepOffset: offset,
		});
		const page =
			trace.stepsPage ??
			(await listSteps(client, trace.runId, options.limit, offset)).page;
		return envelope(trace, offset > 0 || page.hasMore ? page : null);
	});
}

/** Read bounded byte ranges of a stored matrix stability report (or a named sub-part). */
export async function readMatrixContent(options: MatrixContentOptions) {
	return withReadDb(options.dbUrl, async (client) => {
		const matrixId = await resolveJournalId(client, "matrix", options.matrixId);
		const stored = await getStoredStabilityReport(client, matrixId);
		const part: MatrixContentPart = options.part ?? "full";
		let serialized: unknown;
		if (part === "full") {
			serialized = stored.raw;
		} else {
			const payload =
				stored.payload && typeof stored.payload === "object"
					? (stored.payload as unknown as Record<string, unknown>)
					: {};
			const partMap: Record<Exclude<MatrixContentPart, "full">, unknown> = {
				report: payload.report ?? null,
				goldenReport: payload.goldenReport ?? null,
				items: payload.itemAnalysis ?? null,
				betweenValues: payload.betweenValues ?? null,
			};
			serialized = JSON.stringify(partMap[part]);
		}
		const targetValue = applyOptionalJsonPath(serialized, options.jsonPath);
		const bytes = bodyBytes(targetValue);
		const chunk = byteRange(
			bytes,
			options.byteOffset,
			options.maxBytes,
			options.encoding ?? "base64",
		);
		return envelope(
			{
				matrixId,
				part,
				...(options.jsonPath ? { jsonPath: options.jsonPath } : {}),
				fingerprint: stored.fingerprint,
				computedAt: stored.computedAt,
				body: hashedDescriptor(targetValue, true),
				chunk: chunk.dto,
			},
			chunk.page,
		);
	});
}

/** Validate a probe definition by probeId with loaded project AqvenConfig. */
export async function readProbeValidation(options: ProbeValidateOptions) {
	const probesDir = resolveMcpProbesDir(options.probesDir);
	const {
		result: [discovered, config],
	} = await withHotImportScope((importer) =>
		Promise.all([
			discoverProbes(probesDir, { importer }),
			loadAqvenConfig(probesDir, { importer }),
		]),
	);
	const loaded = discovered.probes.get(options.probeId);
	if (!loaded) {
		throw new JournalCliError(
			"not_found",
			`Unknown probe "${options.probeId}". Known probes: ${[...discovered.probes.keys()].join(", ") || "(none)"}`,
		);
	}

	let readClient: Client | undefined;
	let loadGoldenSetRows: ValidateProbeOptions["loadGoldenSetRows"];
	if (options.checkGoldenSet && loaded.definition.golden?.set) {
		try {
			readClient = await createPlatformReadDb(options.dbUrl);
			const db = readClient;
			loadGoldenSetRows = async (setName) => {
				const set = (
					await db.execute({
						sql: `SELECT golden_id FROM golden_sets
						      WHERE name = ? AND status = 'approved'
						      ORDER BY version DESC LIMIT 1`,
						args: [setName],
					})
				).rows[0];
				if (!set) return [];
				const items = await db.execute({
					sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ?",
					args: [String(set.golden_id)],
				});
				return items.rows.map((row) => ({
					item_key: String(row.item_key),
					payload_json: row.payload_json,
				}));
			};
		} catch {
			// No readable journal DB yet — validateProbeDefinition emits an honest note.
			readClient = undefined;
			loadGoldenSetRows = undefined;
		}
	}

	try {
		const validateOptions: ValidateProbeOptions = {
			config,
			allProbes: [...discovered.probes.values()].map((e) => e.definition),
			...(loadGoldenSetRows ? { loadGoldenSetRows } : {}),
		};
		const result = await validateProbeDefinition(
			loaded.definition,
			validateOptions,
		);
		return envelope({
			probeId: options.probeId,
			probesDir,
			valid: result.issues.length === 0,
			issueCount: result.issues.length,
			warningCount: result.warnings.length,
			issues: result.issues,
			warnings: result.warnings,
			notes: result.notes,
		});
	} finally {
		readClient?.close();
	}
}

function resolveMcpProbesDir(explicit?: string): string {
	if (explicit) {
		const dir = path.resolve(explicit);
		if (!existsSync(dir)) {
			throw new JournalCliError(
				"not_found",
				`Probes directory "${dir}" does not exist.`,
			);
		}
		return dir;
	}
	if (process.env.PROBE_DIR) {
		const dir = path.resolve(process.env.PROBE_DIR);
		if (!existsSync(dir)) {
			throw new JournalCliError(
				"not_found",
				`PROBE_DIR "${dir}" does not exist.`,
			);
		}
		return dir;
	}
	for (const candidate of PROBE_DIR_CANDIDATES) {
		const dir = path.resolve(candidate);
		if (existsSync(dir)) return dir;
	}
	throw new JournalCliError(
		"not_found",
		`No probe directory found (tried: ${PROBE_DIR_CANDIDATES.join(", ")}). Set PROBE_DIR explicitly.`,
	);
}

function previewStepBody(
	value: unknown,
	previewBytes: number,
): { preview: string; truncated: boolean; externalFile?: string } | undefined {
	if (previewBytes <= 0 || value === null || value === undefined) {
		return undefined;
	}
	const parsed = storedJson(value);
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const marker = parsed as {
			truncated?: unknown;
			head?: unknown;
			file?: unknown;
		};
		if (marker.truncated === true && typeof marker.head === "string") {
			return {
				preview: marker.head.slice(0, previewBytes),
				truncated: true,
				...(typeof marker.file === "string"
					? { externalFile: marker.file }
					: {}),
			};
		}
	}
	const bytes = bodyBytes(value);
	const slice = bytes.subarray(0, Math.min(previewBytes, bytes.length));
	return {
		preview: new TextDecoder("utf-8", { fatal: false }).decode(slice),
		truncated: bytes.length > previewBytes,
	};
}

function hashedDescriptor(
	value: unknown,
	json: boolean,
): BodyDescriptor & { sha256: string | null } {
	const descriptor = bodyDescriptor(value, json);
	return {
		...descriptor,
		sha256: descriptor.absent
			? null
			: createHash("sha256").update(bodyBytes(value)).digest("hex"),
	};
}

function applyOptionalJsonPath(
	value: unknown,
	jsonPath: string | undefined,
): unknown {
	if (!jsonPath) return value;
	const parsed = storedJson(value);
	const extracted = extractJsonPath(parsed, jsonPath);
	return JSON.stringify(extracted ?? null);
}

function byteRange(
	bytes: Buffer,
	offset: number,
	limit: number,
	encoding: ChunkEncoding = "base64",
) {
	if (offset > bytes.length) {
		throw invalidArgument(
			`offset ${offset} exceeds body byte length ${bytes.length}`,
		);
	}
	const body = bytes.subarray(offset, Math.min(offset + limit, bytes.length));
	const nextOffset = offset + body.length;
	const hasMore = nextOffset < bytes.length;
	const data =
		encoding === "utf8"
			? new TextDecoder("utf-8", { fatal: false }).decode(body)
			: body.toString("base64");
	return {
		dto: {
			offset,
			nextOffset: hasMore ? nextOffset : null,
			encoding,
			data,
		},
		page: { limit, returned: body.length, hasMore },
	};
}

async function withReadDb<T>(
	dbUrl: string | undefined,
	read: (client: Client) => Promise<T>,
): Promise<T> {
	const client = await createPlatformReadDb(dbUrl);
	try {
		return await read(client);
	} finally {
		client.close();
	}
}
