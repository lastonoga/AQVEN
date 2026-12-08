import { readFile } from "node:fs/promises";
import path from "node:path";
import { PLATFORM_SCHEMA_VERSION } from "@aqven/db";
import type { StepRetryTraceEntry, StepToolCallTrace } from "@aqven/shared";
import type { Client } from "@libsql/client";
import {
	type BodyDescriptor,
	type DbInfoDto,
	type EventDto,
	type RunTraceDto,
	type RunTraceStepNodeDto,
	type StepAttemptDto,
	type StepDetailDto,
	type StepFallbackEventDto,
	bodyValue,
	decodeStoredBody,
	storedJson,
} from "./dto";
import { JournalCliError, invalidArgument } from "./errors";
import {
	getAttemptBodies,
	getRun,
	listEvents,
	listRunStepAttempts,
	listSteps,
	nullableStoredText,
	nullableString,
} from "./model";
import { resolveJournalId } from "./prefix";

type Row = Record<string, unknown>;
const FULL = 1_000_000;
const EMPTY_BODY: BodyDescriptor = { absent: true, bytes: 0, jsonValid: null };

export interface StepRecord extends StepDetailDto {
	runProbeId: string;
	runProbeHash: string;
	inputRaw: unknown;
	outputRaw: unknown;
}

/** Combine optional runId with a step selector when passed separately (e.g. MCP). */
export function combineStepSelector(step: string, runId?: string): string {
	if (runId === undefined) return step;
	const colonIndex = step.indexOf(":");
	if (colonIndex === -1) return `${runId}:${step}`;
	if (step.slice(0, colonIndex) === runId) return step;
	throw invalidArgument(
		`Conflicting runId "${runId}" and step selector "${step}"`,
	);
}

/**
 * Resolve a step target by exact stepRowId, unique stepRowId prefix,
 * or semantic `<runIdOrPrefix>:<stepId>[#<1-based-occurrence>]`.
 */
export async function resolveStepTarget(
	client: Client,
	target: string,
): Promise<string> {
	if (!target)
		throw invalidArgument("step requires a step id or <runId>:<stepId>");
	const exact = await client.execute({
		sql: "SELECT step_row_id FROM steps WHERE step_row_id = ? LIMIT 1",
		args: [target],
	});
	if (exact.rows[0]) return String(exact.rows[0].step_row_id);

	const colonIndex = target.indexOf(":");
	if (colonIndex === -1) {
		return resolveJournalId(client, "step", target);
	}

	const runIdOrPrefix = target.slice(0, colonIndex);
	const rawStepPart = target.slice(colonIndex + 1);
	if (!runIdOrPrefix || !rawStepPart) {
		throw invalidArgument(
			`Step selector "${target}" must be <runId>:<stepId> or <runId>:<stepId>#<N>`,
		);
	}

	let stepId = rawStepPart;
	let occurrence: number | undefined;
	const hashIndex = rawStepPart.lastIndexOf("#");
	if (hashIndex !== -1) {
		const suffix = rawStepPart.slice(hashIndex + 1);
		stepId = rawStepPart.slice(0, hashIndex);
		if (!stepId || !/^\d+$/.test(suffix)) {
			throw invalidArgument(
				`Step occurrence selector "${target}" must end with #<positive-integer>`,
			);
		}
		occurrence = Number(suffix);
		if (!Number.isInteger(occurrence) || occurrence < 1) {
			throw invalidArgument(
				`Step occurrence index in "${target}" must be >= 1`,
			);
		}
	}

	const runId = await resolveJournalId(client, "run", runIdOrPrefix);
	const matches = await client.execute({
		sql: `SELECT step_row_id, status, step_type, started_at
		      FROM steps
		      WHERE run_id = ? AND step_id = ?
		      ORDER BY started_at, step_row_id`,
		args: [runId, stepId],
	});
	if (matches.rows.length === 0) {
		throw new JournalCliError(
			"not_found",
			`Step "${stepId}" not found in run "${runId}"`,
		);
	}
	if (occurrence !== undefined) {
		if (occurrence > matches.rows.length) {
			throw new JournalCliError(
				"not_found",
				`Step "${stepId}" in run "${runId}" has ${matches.rows.length} occurrence(s); #${occurrence} not found`,
			);
		}
		return String(matches.rows[occurrence - 1].step_row_id);
	}
	if (matches.rows.length > 1) {
		const candidates = matches.rows.map(
			(_row, index) => `${runId}:${stepId}#${index + 1}`,
		);
		const details = matches.rows
			.map(
				(row, index) =>
					`#${index + 1} stepRowId=${String(row.step_row_id)} status=${String(row.status)} type=${String(row.step_type)} startedAt=${String(row.started_at)}`,
			)
			.join("; ");
		throw new JournalCliError(
			"ambiguous_id",
			`Step "${stepId}" in run "${runId}" matched ${matches.rows.length} occurrences (${details}). Use ${runId}:${stepId}#<N> or a stepRowId.`,
			candidates,
		);
	}
	return String(matches.rows[0].step_row_id);
}

export async function getStep(
	client: Client,
	idOrSelector: string,
): Promise<StepRecord> {
	const stepRowId = await resolveStepTarget(client, idOrSelector);
	const result = await client.execute({
		sql: `SELECT s.step_row_id, s.run_id, s.step_id, s.step_type,
		             CAST(s.name AS BLOB) AS name, typeof(s.name) AS name_storage,
		             s.parent_step_row_id, s.status,
		             CAST(s.input_json AS BLOB) AS input_json, typeof(s.input_json) AS input_json_storage,
		             CAST(s.output_json AS BLOB) AS output_json, typeof(s.output_json) AS output_json_storage,
		             CAST(s.error AS BLOB) AS error, typeof(s.error) AS error_storage,
		             s.started_at, s.finished_at,
		             r.probe_id AS run_probe_id, r.probe_hash AS run_probe_hash,
		             (s.input_json IS NULL) AS input_absent,
		             COALESCE(length(CAST(s.input_json AS BLOB)), 0) AS input_bytes,
		             CASE WHEN s.input_json IS NULL THEN NULL ELSE json_valid(s.input_json) END AS input_json_valid,
		             (s.output_json IS NULL) AS output_absent,
		             COALESCE(length(CAST(s.output_json AS BLOB)), 0) AS output_bytes,
		             CASE WHEN s.output_json IS NULL THEN NULL ELSE json_valid(s.output_json) END AS output_json_valid
		      FROM steps s JOIN runs r ON r.run_id = s.run_id
		      WHERE s.step_row_id = ?`,
		args: [stepRowId],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row)
		throw new JournalCliError("not_found", `Step "${stepRowId}" not found`);

	const runId = String(row.run_id);
	const runProbeHash = String(row.run_probe_hash);
	const stepId = String(row.step_id);
	const stepType = String(row.step_type);
	const parentStepRowId = nullableString(row.parent_step_row_id);

	const [runStepsResult, events, graphMeta] = await Promise.all([
		client.execute({
			sql: "SELECT step_row_id, step_id FROM steps WHERE run_id = ?",
			args: [runId],
		}),
		listEvents(
			client,
			runId,
			["llm_retry", "llm_fallback", "tool_call", "tool_result", "tool_error"],
			FULL,
		),
		loadRunGraphMeta(client, runProbeHash),
	]);
	const stepIdByRowId = new Map(
		runStepsResult.rows.map((s) => [String(s.step_row_id), String(s.step_id)]),
	);
	const hierarchy = resolveStepHierarchy(
		{ stepId, stepType, parentStepRowId },
		stepIdByRowId,
		graphMeta.graphParentById,
		graphMeta.nodeById.get(stepId),
	);
	const retryTraces = collectStepRetryTraces(events.items);
	const fallbackEvents = collectStepFallbackEvents(events.items);
	const toolCallTraces = collectStepToolCallTraces(events.items);
	const retryTrace = mergeStepScopedEvents(
		retryTraces.byStepRowId.get(stepRowId),
		retryTraces.byStage.get(stepId),
	);
	const stepFallbacks = mergeStepScopedEvents(
		fallbackEvents.byStepRowId.get(stepRowId),
		fallbackEvents.byStage.get(stepId),
	);
	const stepToolCalls = mergeStepScopedEvents(
		toolCallTraces.byStepRowId.get(stepRowId),
		toolCallTraces.byStage.get(stepId),
	);

	return {
		stepRowId,
		runId,
		runProbeId: String(row.run_probe_id),
		runProbeHash,
		stepId,
		stepType,
		name: nullableStoredText(row.name, row.name_storage, "steps.name"),
		parentStepRowId,
		...hierarchy,
		status: String(row.status),
		startedAt: String(row.started_at),
		finishedAt: nullableString(row.finished_at),
		error: nullableStoredText(row.error, row.error_storage, "steps.error"),
		...(retryTrace.length > 0 ? { retryTrace } : {}),
		...(stepToolCalls.length > 0 ? { toolCalls: stepToolCalls } : {}),
		...(stepFallbacks.length > 0 ? { fallbackEvents: stepFallbacks } : {}),
		input: descriptor(row, "input"),
		output: descriptor(row, "output"),
		inputRaw: decodeStoredBody(row.input_json, row.input_json_storage),
		outputRaw: decodeStoredBody(row.output_json, row.output_json_storage),
	};
}

/** Return attempts linked to a specific step row (or legacy stage/itemKey fallback). */
export async function getStepAttempts(
	client: Client,
	step: Pick<StepRecord, "runId" | "stepRowId" | "stepId">,
): Promise<StepAttemptDto[]> {
	const allAttempts = await listRunStepAttempts(client, step.runId);
	return allAttempts.filter((attempt) => attemptMatchesStep(attempt, step));
}

/** Return full attempt bodies (prompt, modelMessages, rawOutput, parsedOutput, etc.) for a step. */
export async function getStepAttemptPayloads(
	client: Client,
	step: Pick<StepRecord, "runId" | "stepRowId" | "stepId">,
) {
	const attempts = await getStepAttempts(client, step);
	const payloads = [];
	for (const attempt of attempts) {
		const bodies = await getAttemptBodies(client, attempt.attemptId);
		payloads.push({
			attemptId: attempt.attemptId,
			attemptSeq: attempt.attemptSeq,
			status: attempt.status,
			modelRequested: attempt.modelRequested,
			modelObserved: attempt.modelObserved,
			providerObserved: attempt.providerObserved,
			durationMs: attempt.durationMs,
			finishReason: attempt.finishReason,
			error: attempt.error,
			prompt: bodies.prompt == null ? null : bodyValue(bodies.prompt, false),
			modelMessages:
				bodies.model_messages == null
					? null
					: bodyValue(bodies.model_messages, true),
			rawOutput:
				bodies.raw_output == null ? null : bodyValue(bodies.raw_output, false),
			parsedOutput:
				bodies.parsed_output == null
					? null
					: bodyValue(bodies.parsed_output, true),
			errorDetails:
				bodies.error_details_json == null
					? null
					: bodyValue(bodies.error_details_json, true),
			usage:
				bodies.usage_json == null ? null : bodyValue(bodies.usage_json, true),
		});
	}
	return payloads;
}

/** Build hierarchical execution trace for a run (step tree, attempts, retries, fallbacks, costs). */
export async function getRunTrace(
	client: Client,
	idOrPrefix: string,
	options: {
		includeAttempts?: boolean;
		stepLimit?: number;
		stepOffset?: number;
	} = {},
): Promise<RunTraceDto> {
	const includeAttempts = options.includeAttempts ?? true;
	const stepLimit = options.stepLimit ?? FULL;
	const stepOffset = options.stepOffset ?? 0;
	const run = await getRun(client, idOrPrefix);
	const [stepsPage, allAttempts, eventsPage, graphMeta] = await Promise.all([
		listSteps(client, run.runId, stepLimit, stepOffset),
		listRunStepAttempts(client, run.runId),
		listEvents(client, run.runId, undefined, FULL),
		loadRunGraphMeta(client, run.probeHash),
	]);
	const steps = stepsPage.items;
	const stepRowIds = new Set(steps.map((s) => s.stepRowId));
	const stepIdByRowId = new Map(steps.map((s) => [s.stepRowId, s.stepId]));
	const stepRowsByStepId = new Map<string, typeof steps>();
	for (const step of steps) {
		const list = stepRowsByStepId.get(step.stepId) ?? [];
		list.push(step);
		stepRowsByStepId.set(step.stepId, list);
	}

	const attemptsByStepRow = new Map<string, StepAttemptDto[]>();
	const unassignedAttempts: StepAttemptDto[] = [];
	for (const attempt of allAttempts) {
		if (attempt.stepRowId) {
			if (stepRowIds.has(attempt.stepRowId)) {
				const list = attemptsByStepRow.get(attempt.stepRowId) ?? [];
				list.push(attempt);
				attemptsByStepRow.set(attempt.stepRowId, list);
			} else {
				unassignedAttempts.push(attempt);
			}
			continue;
		}
		const legacyCandidates = legacyStepIdCandidates(attempt);
		const targetStep = legacyCandidates
			.flatMap((id) => stepRowsByStepId.get(id) ?? [])
			.at(0);
		if (targetStep) {
			const list = attemptsByStepRow.get(targetStep.stepRowId) ?? [];
			list.push(attempt);
			attemptsByStepRow.set(targetStep.stepRowId, list);
		} else {
			unassignedAttempts.push(attempt);
		}
	}

	const retryTraces = collectStepRetryTraces(eventsPage.items);
	const fallbackEvents = collectStepFallbackEvents(eventsPage.items);
	const toolCallTraces = collectStepToolCallTraces(eventsPage.items);

	let retryCount = 0;
	let fallbackCount = 0;
	const nodeByRowId = new Map<string, RunTraceStepNodeDto>();
	const orderedNodes: RunTraceStepNodeDto[] = steps.map((step) => {
		const linkedAttempts = (attemptsByStepRow.get(step.stepRowId) ?? []).sort(
			(a, b) => a.attemptSeq - b.attemptSeq,
		);
		const retryTrace = mergeStepScopedEvents(
			retryTraces.byStepRowId.get(step.stepRowId),
			retryTraces.byStage.get(step.stepId),
		);
		const stepFallbacks = mergeStepScopedEvents(
			fallbackEvents.byStepRowId.get(step.stepRowId),
			fallbackEvents.byStage.get(step.stepId),
		);
		const stepToolCalls = mergeStepScopedEvents(
			toolCallTraces.byStepRowId.get(step.stepRowId),
			toolCallTraces.byStage.get(step.stepId),
		);
		retryCount += retryTrace.length;
		fallbackCount += stepFallbacks.length;
		const hierarchy = resolveStepHierarchy(
			step,
			stepIdByRowId,
			graphMeta.graphParentById,
			graphMeta.nodeById.get(step.stepId),
		);
		const errorCodes = Array.from(
			new Set(
				linkedAttempts
					.map((a) => a.error?.code)
					.filter((code): code is string => Boolean(code)),
			),
		);
		const node: RunTraceStepNodeDto = {
			stepRowId: step.stepRowId,
			stepId: step.stepId,
			stepType: step.stepType,
			name: step.name,
			parentStepRowId: step.parentStepRowId,
			...hierarchy,
			status: step.status,
			startedAt: step.startedAt,
			finishedAt: step.finishedAt,
			durationMs: msBetween(step.startedAt, step.finishedAt),
			costUsd: linkedAttempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0),
			error: step.error,
			errorCodes,
			attemptCount: linkedAttempts.length,
			...(includeAttempts ? { attempts: linkedAttempts } : {}),
			...(retryTrace.length > 0 ? { retryTrace } : {}),
			...(stepToolCalls.length > 0 ? { toolCalls: stepToolCalls } : {}),
			...(stepFallbacks.length > 0 ? { fallbackEvents: stepFallbacks } : {}),
			input: step.input,
			output: step.output,
			children: [],
		};
		nodeByRowId.set(node.stepRowId, node);
		return node;
	});

	const roots = buildTraceTree(orderedNodes, nodeByRowId, graphMeta);

	const keyEvents = eventsPage.items.filter(
		(event) =>
			event.type === "llm_fallback" ||
			event.type === "llm_retry" ||
			event.type === "run_orphaned_finalized" ||
			/error|fail|abort/i.test(event.type),
	);

	return {
		runId: run.runId,
		probeId: run.probeId,
		probeHash: run.probeHash,
		status: run.status,
		startedAt: run.startedAt,
		finishedAt: run.finishedAt,
		durationMs: msBetween(run.startedAt, run.finishedAt),
		totalCostUsd: allAttempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0),
		stepCount: orderedNodes.length,
		attemptCount: allAttempts.length,
		retryCount,
		fallbackCount,
		error: run.error,
		steps: roots,
		...(stepOffset > 0 || stepsPage.page.hasMore
			? { stepsPage: stepsPage.page }
			: {}),
		unassignedAttempts: includeAttempts ? unassignedAttempts : [],
		keyEvents,
	};
}

export async function readFullStepBody(
	stepRowId: string,
	value: unknown,
	probeId?: string,
	projectDir: string = process.cwd(),
): Promise<unknown> {
	if (value === null || value === undefined) {
		throw new JournalCliError(
			"missing_body",
			`Step ${stepRowId} body is absent`,
		);
	}
	const parsed = storedJson(value);
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const marker = parsed as { truncated?: unknown; file?: unknown };
		if (marker.truncated === true) {
			if (typeof marker.file !== "string" || !marker.file) {
				throw new JournalCliError(
					"missing_body",
					`Step ${stepRowId} is truncated in the journal and has no full-body file reference`,
				);
			}
			const candidates = path.isAbsolute(marker.file)
				? [marker.file]
				: [
						...(probeId
							? [
									path.resolve(
										projectDir,
										".aqven",
										"runs",
										probeId,
										marker.file,
									),
								]
							: []),
						path.resolve(projectDir, marker.file),
					];
			for (const candidate of candidates) {
				try {
					return await readFile(candidate);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			throw new JournalCliError(
				"missing_body",
				`Step ${stepRowId} full body file "${marker.file}" was not found (tried: ${candidates.join(", ")})`,
			);
		}
	}
	return value;
}

export async function getDbInfo(
	client: Client,
	includeCounts: boolean,
): Promise<DbInfoDto> {
	const [userVersion, journalMode] = await Promise.all([
		client.execute("PRAGMA user_version"),
		client.execute("PRAGMA journal_mode"),
	]);
	const info: DbInfoDto = {
		schemaVersion: PLATFORM_SCHEMA_VERSION,
		userVersion: Number(userVersion.rows[0]?.user_version ?? 0),
		journalMode: String(journalMode.rows[0]?.journal_mode ?? "unknown"),
	};
	if (!includeCounts) return info;
	const tables = await client.execute(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
	);
	const counts: Record<string, number> = {};
	for (const row of tables.rows) {
		const name = String(row.name);
		const quoted = `"${name.replaceAll('"', '""')}"`;
		const result = await client.execute(`SELECT COUNT(*) AS n FROM ${quoted}`);
		counts[name] = Number(result.rows[0]?.n ?? 0);
	}
	info.counts = counts;
	return info;
}

function descriptor(row: Row, prefix: "input" | "output"): BodyDescriptor {
	if (Number(row[`${prefix}_absent`]) === 1) {
		return { absent: true, bytes: 0, jsonValid: null };
	}
	return {
		absent: false,
		bytes: Number(row[`${prefix}_bytes`]),
		jsonValid: Number(row[`${prefix}_json_valid`]) === 1,
	};
}

function msBetween(
	startedAt: string,
	finishedAt: string | null,
): number | null {
	if (!finishedAt) return null;
	const start = Date.parse(startedAt);
	const end = Date.parse(finishedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
	return Math.max(0, end - start);
}

function legacyStepIdCandidates(
	attempt: Pick<StepAttemptDto, "stage" | "itemKey">,
): string[] {
	const candidates: string[] = [];
	if (attempt.stage && attempt.itemKey != null) {
		candidates.push(`${attempt.stage}[${attempt.itemKey}]`);
	}
	if (attempt.stage) {
		candidates.push(attempt.stage);
	}
	return candidates;
}

function attemptMatchesStep(
	attempt: StepAttemptDto,
	step: Pick<StepRecord, "stepRowId" | "stepId">,
): boolean {
	if (attempt.stepRowId) return attempt.stepRowId === step.stepRowId;
	return legacyStepIdCandidates(attempt).includes(step.stepId);
}

async function loadRunGraphMeta(
	client: Client,
	probeHash: string,
): Promise<{
	nodeById: Map<string, Record<string, unknown>>;
	graphParentById: Map<string, string>;
}> {
	const nodeById = new Map<string, Record<string, unknown>>();
	const graphParentById = new Map<string, string>();
	const result = await client.execute({
		sql: `SELECT CAST(content_json AS BLOB) AS content_json,
		             typeof(content_json) AS content_json_storage
		      FROM definitions WHERE hash = ?`,
		args: [probeHash],
	});
	const row = result.rows[0] as unknown as Row | undefined;
	if (!row) return { nodeById, graphParentById };
	const content = storedJson(
		decodeStoredBody(row.content_json, row.content_json_storage),
	);
	if (!content || typeof content !== "object") {
		return { nodeById, graphParentById };
	}
	const graph = (content as { graph?: { nodes?: unknown } }).graph;
	const nodes = Array.isArray(graph?.nodes)
		? (graph.nodes as Array<Record<string, unknown>>)
		: [];
	const visit = (
		list: Array<Record<string, unknown>>,
		parentId: string | undefined,
	): void => {
		for (const node of list) {
			if (!node || typeof node !== "object") continue;
			const id = typeof node.id === "string" ? node.id : undefined;
			if (id) {
				nodeById.set(id, node);
				const explicitParent =
					typeof node.parentStepId === "string" ? node.parentStepId : parentId;
				if (explicitParent && explicitParent !== id) {
					graphParentById.set(id, explicitParent);
				}
			}
			if (Array.isArray(node.children)) {
				visit(node.children as Array<Record<string, unknown>>, id ?? parentId);
			}
		}
	};
	visit(nodes, undefined);
	return { nodeById, graphParentById };
}

function resolveStepHierarchy(
	step: {
		stepId: string;
		stepType: string;
		parentStepRowId: string | null;
	},
	stepIdByRowId: Map<string, string>,
	graphParentById: Map<string, string>,
	node: Record<string, unknown> | undefined,
): { parentStepId?: string; iteration?: number } {
	const loopMatch =
		step.stepType === "loop-iteration"
			? /^(.+?)\[(\d+)(?:\.\d+)?\](?:\..+)?$/.exec(step.stepId)
			: null;
	const foreachMatch =
		step.stepType === "foreach-item"
			? /^(.+?)\[([^\]]+)\](?:\..+)?$/.exec(step.stepId)
			: null;
	const parentStepId =
		(step.parentStepRowId
			? stepIdByRowId.get(step.parentStepRowId)
			: undefined) ??
		graphParentById.get(step.stepId) ??
		(loopMatch ? loopMatch[1] : undefined) ??
		(foreachMatch ? foreachMatch[1] : undefined);
	const iteration = loopMatch
		? Number(loopMatch[2])
		: typeof node?.iteration === "number" && Number.isFinite(node.iteration)
			? node.iteration
			: undefined;
	return {
		...(parentStepId ? { parentStepId } : {}),
		...(iteration !== undefined ? { iteration } : {}),
	};
}

function subtreeStats(node: RunTraceStepNodeDto): {
	costUsd: number;
	attemptCount: number;
	errorCodes: string[];
	error: string | null;
} {
	const isVirtual = node.stepRowId.startsWith("virtual:");
	let costUsd = isVirtual ? 0 : node.costUsd;
	let attemptCount = isVirtual ? 0 : node.attemptCount;
	const errorCodes = isVirtual ? [] : [...node.errorCodes];
	let error: string | null = isVirtual ? null : node.error;
	for (const child of node.children) {
		const childStats = subtreeStats(child);
		costUsd += childStats.costUsd;
		attemptCount += childStats.attemptCount;
		errorCodes.push(...childStats.errorCodes);
		if (!error && childStats.error) error = childStats.error;
	}
	return {
		costUsd,
		attemptCount,
		errorCodes: Array.from(new Set(errorCodes)),
		error,
	};
}

function aggregateVirtualContainer(node: RunTraceStepNodeDto): void {
	for (const child of node.children) {
		if (child.stepRowId.startsWith("virtual:")) {
			aggregateVirtualContainer(child);
		}
	}
	if (node.children.length === 0) return;

	const statuses = node.children.map((child) => child.status);
	if (statuses.includes("error")) node.status = "error";
	else if (statuses.includes("aborted")) node.status = "aborted";
	else if (statuses.includes("running")) node.status = "running";
	else if (statuses.every((s) => s === "skipped")) node.status = "skipped";
	else node.status = "success";

	const started = node.children.map((child) => child.startedAt).sort();
	node.startedAt = started[0] ?? node.startedAt;
	const anyOpen = node.children.some((child) => child.finishedAt === null);
	if (anyOpen) {
		node.finishedAt = null;
		node.durationMs = null;
	} else {
		const finished = node.children
			.map((child) => child.finishedAt)
			.filter((value): value is string => value !== null)
			.sort();
		node.finishedAt = finished.at(-1) ?? null;
		node.durationMs = msBetween(node.startedAt, node.finishedAt);
	}
	const stats = subtreeStats(node);
	node.costUsd = stats.costUsd;
	node.attemptCount = stats.attemptCount;
	node.errorCodes = stats.errorCodes;
	node.error = node.status === "error" ? stats.error : null;
}

function createVirtualContainerNode(
	parentStepId: string,
	graphMeta: {
		nodeById: Map<string, Record<string, unknown>>;
		graphParentById: Map<string, string>;
	},
): RunTraceStepNodeDto {
	const graphNode = graphMeta.nodeById.get(parentStepId);
	const stepType =
		typeof graphNode?.pattern === "string" && graphNode.pattern.length > 0
			? graphNode.pattern
			: typeof graphNode?.type === "string" && graphNode.type.length > 0
				? graphNode.type
				: "composite";
	const name =
		typeof graphNode?.purpose === "string" && graphNode.purpose.length > 0
			? graphNode.purpose
			: typeof graphNode?.name === "string" && graphNode.name.length > 0
				? graphNode.name
				: null;
	const grandParent = graphMeta.graphParentById.get(parentStepId);
	return {
		stepRowId: `virtual:${parentStepId}`,
		stepId: parentStepId,
		stepType,
		name,
		parentStepRowId: null,
		...(grandParent && grandParent !== parentStepId
			? { parentStepId: grandParent }
			: {}),
		status: "success",
		startedAt: "",
		finishedAt: null,
		durationMs: null,
		costUsd: 0,
		error: null,
		errorCodes: [],
		attemptCount: 0,
		input: EMPTY_BODY,
		output: EMPTY_BODY,
		children: [],
	};
}

function buildTraceTree(
	orderedNodes: RunTraceStepNodeDto[],
	nodeByRowId: Map<string, RunTraceStepNodeDto>,
	graphMeta: {
		nodeById: Map<string, Record<string, unknown>>;
		graphParentById: Map<string, string>;
	},
): RunTraceStepNodeDto[] {
	let topLevel: RunTraceStepNodeDto[] = [];
	const assignedParent = new Map<string, RunTraceStepNodeDto>();
	for (const node of orderedNodes) {
		const parentNode = findParentTraceNode(node, nodeByRowId, orderedNodes);
		if (
			parentNode &&
			!wouldCreateCycle(parentNode, node.stepRowId, assignedParent)
		) {
			assignedParent.set(node.stepRowId, parentNode);
			parentNode.children.push(node);
		} else {
			topLevel.push(node);
		}
	}

	const virtualByStepId = new Map<string, RunTraceStepNodeDto>();
	const seenContainers = new Set<string>();
	let createdVirtual = true;
	while (createdVirtual) {
		createdVirtual = false;
		const nextTopLevel: RunTraceStepNodeDto[] = [];
		for (const node of topLevel) {
			const parentId = node.parentStepId;
			if (!parentId || parentId === node.stepId) {
				nextTopLevel.push(node);
				continue;
			}
			// Prefer existing real parent if a virtual child links to a real row.
			const realParent = findParentTraceNode(node, nodeByRowId, orderedNodes);
			if (
				realParent &&
				!wouldCreateCycle(realParent, node.stepRowId, assignedParent)
			) {
				assignedParent.set(node.stepRowId, realParent);
				realParent.children.push(node);
				continue;
			}
			let container = virtualByStepId.get(parentId);
			if (!container) {
				if (seenContainers.has(parentId)) {
					nextTopLevel.push(node);
					continue;
				}
				seenContainers.add(parentId);
				container = createVirtualContainerNode(parentId, graphMeta);
				virtualByStepId.set(parentId, container);
				nextTopLevel.push(container);
				createdVirtual = true;
			}
			if (!wouldCreateCycle(container, node.stepRowId, assignedParent)) {
				assignedParent.set(node.stepRowId, container);
				container.children.push(node);
			} else {
				nextTopLevel.push(node);
			}
		}
		topLevel = nextTopLevel;
	}

	const aggregated = new Set<string>();
	const aggregateOnce = (node: RunTraceStepNodeDto): void => {
		if (aggregated.has(node.stepRowId)) return;
		aggregated.add(node.stepRowId);
		aggregateVirtualContainer(node);
	};
	for (const container of virtualByStepId.values()) {
		aggregateOnce(container);
	}
	return topLevel;
}

function findParentTraceNode(
	node: RunTraceStepNodeDto,
	nodeByRowId: Map<string, RunTraceStepNodeDto>,
	orderedNodes: RunTraceStepNodeDto[],
): RunTraceStepNodeDto | undefined {
	if (node.parentStepRowId) {
		const byRow = nodeByRowId.get(node.parentStepRowId);
		if (byRow && byRow !== node) return byRow;
	}
	if (!node.parentStepId) return undefined;
	const candidates = orderedNodes.filter(
		(candidate) =>
			candidate.stepId === node.parentStepId &&
			candidate.stepRowId !== node.stepRowId,
	);
	if (candidates.length === 0) return undefined;
	if (candidates.length === 1) return candidates[0];
	const preceding = candidates.filter(
		(candidate) => candidate.startedAt <= node.startedAt,
	);
	return preceding.at(-1) ?? candidates[0];
}

function wouldCreateCycle(
	candidateParent: RunTraceStepNodeDto,
	childRowId: string,
	assignedParent: Map<string, RunTraceStepNodeDto>,
): boolean {
	const seen = new Set<string>([childRowId]);
	let current: RunTraceStepNodeDto | undefined = candidateParent;
	while (current) {
		if (seen.has(current.stepRowId)) return true;
		seen.add(current.stepRowId);
		current = assignedParent.get(current.stepRowId);
	}
	return false;
}

function mergeStepScopedEvents<T>(
	byRow: T[] | undefined,
	byStage: T[] | undefined,
): T[] {
	if (byRow && byStage) return [...byRow, ...byStage];
	return byRow ?? byStage ?? [];
}

function positiveInt(value: unknown): number | undefined {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

function toRetryTraceEntry(
	event: EventDto,
	p: Record<string, unknown>,
): StepRetryTraceEntry {
	const details = (p.details ?? {}) as Record<string, unknown>;
	const repair = details.repair === true;
	const round = repair ? positiveInt(details.round) : undefined;
	const attempt = repair ? undefined : positiveInt(p.attempt);
	const maxRetries = repair ? undefined : positiveInt(p.maxRetries);
	const issuesCount = Number(details.issuesCount);
	const issuesTop = Array.isArray(details.issuesTop)
		? details.issuesTop.map((issue) => {
				const r = (issue ?? {}) as Record<string, unknown>;
				return {
					...(typeof r.path === "string" ? { path: r.path } : {}),
					...(typeof r.code === "string" ? { code: r.code } : {}),
					...(typeof r.message === "string" ? { message: r.message } : {}),
				};
			})
		: undefined;
	return {
		class: typeof p.class === "string" ? p.class : "unknown",
		repair,
		...(round !== undefined ? { round } : {}),
		...(attempt !== undefined ? { attempt } : {}),
		...(maxRetries !== undefined ? { maxRetries } : {}),
		...(p.retryBudget === "bounded" || p.retryBudget === "until_success"
			? { retryBudget: p.retryBudget }
			: {}),
		...(typeof p.message === "string" ? { message: p.message } : {}),
		...(Number.isFinite(issuesCount) && issuesCount >= 0
			? { issuesCount: Math.trunc(issuesCount) }
			: {}),
		...(issuesTop !== undefined ? { issuesTop } : {}),
		at: event.createdAt,
	};
}

function collectStepScoped<T>(
	events: EventDto[],
	eventType: string,
	mapPayload: (event: EventDto, payload: Record<string, unknown>) => T,
): {
	byStepRowId: Map<string, T[]>;
	byStage: Map<string, T[]>;
} {
	const byStepRowId = new Map<string, T[]>();
	const byStage = new Map<string, T[]>();
	for (const event of events) {
		if (event.type !== eventType) continue;
		const payload =
			event.payload && typeof event.payload === "object"
				? (event.payload as Record<string, unknown>)
				: {};
		const stepRowId =
			typeof payload.stepRowId === "string" && payload.stepRowId.length > 0
				? payload.stepRowId
				: undefined;
		const stage =
			typeof payload.stage === "string" && payload.stage.length > 0
				? payload.stage
				: undefined;
		if (!stepRowId && !stage) continue;
		const entry = mapPayload(event, payload);
		if (stepRowId) {
			const list = byStepRowId.get(stepRowId) ?? [];
			list.push(entry);
			byStepRowId.set(stepRowId, list);
		} else if (stage) {
			const list = byStage.get(stage) ?? [];
			list.push(entry);
			byStage.set(stage, list);
		}
	}
	return { byStepRowId, byStage };
}

function collectStepRetryTraces(events: EventDto[]) {
	return collectStepScoped(events, "llm_retry", toRetryTraceEntry);
}

/** Correlate tool_call + tool_result / tool_error events by (stepRowId | stage, toolCallId) in deterministic start order. */
export function collectStepToolCallTraces(
	events: ReadonlyArray<{ type: string; payload: unknown; createdAt: string }>,
): {
	byStepRowId: Map<string, StepToolCallTrace[]>;
	byStage: Map<string, StepToolCallTrace[]>;
} {
	const byStepRowId = new Map<string, StepToolCallTrace[]>();
	const byStage = new Map<string, StepToolCallTrace[]>();
	const byCorrKey = new Map<string, StepToolCallTrace>();

	for (const [idx, event] of events.entries()) {
		if (
			event.type !== "tool_call" &&
			event.type !== "tool_result" &&
			event.type !== "tool_error"
		) {
			continue;
		}
		const payload =
			event.payload &&
			typeof event.payload === "object" &&
			!Array.isArray(event.payload)
				? (event.payload as Record<string, unknown>)
				: {};
		const stepRowId =
			typeof payload.stepRowId === "string" && payload.stepRowId.length > 0
				? payload.stepRowId
				: undefined;
		const stage =
			typeof payload.stage === "string" && payload.stage.length > 0
				? payload.stage
				: undefined;
		if (!stepRowId && !stage) continue;

		const toolCallId =
			typeof payload.toolCallId === "string" && payload.toolCallId.length > 0
				? payload.toolCallId
				: `${event.type}-${idx}`;
		const toolName =
			typeof payload.toolName === "string" && payload.toolName.length > 0
				? payload.toolName
				: "unknown";
		const agentName =
			typeof payload.agentName === "string" && payload.agentName.length > 0
				? payload.agentName
				: undefined;
		const scopePrefix = stepRowId ? `row:${stepRowId}` : `stage:${stage}`;
		const corrKey = `${scopePrefix}::${toolCallId}`;

		const appendToBucket = (entry: StepToolCallTrace): void => {
			if (stepRowId) {
				const list = byStepRowId.get(stepRowId) ?? [];
				list.push(entry);
				byStepRowId.set(stepRowId, list);
			} else if (stage) {
				const list = byStage.get(stage) ?? [];
				list.push(entry);
				byStage.set(stage, list);
			}
			byCorrKey.set(corrKey, entry);
		};

		if (event.type === "tool_call") {
			const existing = byCorrKey.get(corrKey);
			if (existing) {
				existing.startedAt = existing.startedAt ?? event.createdAt;
				if (existing.toolName === "unknown" && toolName !== "unknown") {
					existing.toolName = toolName;
				}
				if (!existing.agentName && agentName) {
					existing.agentName = agentName;
				}
				if (
					existing.inputPreview === undefined &&
					payload.inputPreview !== undefined
				) {
					existing.inputPreview = payload.inputPreview;
				}
			} else {
				appendToBucket({
					toolCallId,
					toolName,
					...(agentName ? { agentName } : {}),
					status: "running",
					startedAt: event.createdAt,
					...(payload.inputPreview !== undefined
						? { inputPreview: payload.inputPreview }
						: {}),
				});
			}
			continue;
		}

		const explicitDuration =
			typeof payload.durationMs === "number" &&
			Number.isFinite(payload.durationMs)
				? Math.max(0, payload.durationMs)
				: undefined;

		if (event.type === "tool_result") {
			const existing = byCorrKey.get(corrKey);
			if (existing) {
				existing.status = "ok";
				if (explicitDuration !== undefined) {
					existing.durationMs = explicitDuration;
				} else if (existing.startedAt) {
					const computed = msBetween(existing.startedAt, event.createdAt);
					if (computed !== null) existing.durationMs = computed;
				}
				if (payload.outputPreview !== undefined) {
					existing.outputPreview = payload.outputPreview;
				}
				if (!existing.agentName && agentName) {
					existing.agentName = agentName;
				}
				if (existing.toolName === "unknown" && toolName !== "unknown") {
					existing.toolName = toolName;
				}
			} else {
				appendToBucket({
					toolCallId,
					toolName,
					...(agentName ? { agentName } : {}),
					status: "ok",
					...(explicitDuration !== undefined
						? { durationMs: explicitDuration }
						: {}),
					...(payload.outputPreview !== undefined
						? { outputPreview: payload.outputPreview }
						: {}),
				});
			}
			continue;
		}

		// event.type === "tool_error"
		const errText =
			typeof payload.error === "string" && payload.error.length > 0
				? payload.error
				: payload.error &&
						typeof payload.error === "object" &&
						typeof (payload.error as { message?: unknown }).message ===
							"string" &&
						((payload.error as { message: string }).message?.length ?? 0) > 0
					? (payload.error as { message: string }).message
					: undefined;
		const existing = byCorrKey.get(corrKey);
		if (existing) {
			existing.status = "error";
			if (explicitDuration !== undefined) {
				existing.durationMs = explicitDuration;
			} else if (existing.startedAt) {
				const computed = msBetween(existing.startedAt, event.createdAt);
				if (computed !== null) existing.durationMs = computed;
			}
			if (errText !== undefined) {
				existing.error = errText;
			}
			if (!existing.agentName && agentName) {
				existing.agentName = agentName;
			}
			if (existing.toolName === "unknown" && toolName !== "unknown") {
				existing.toolName = toolName;
			}
		} else {
			appendToBucket({
				toolCallId,
				toolName,
				...(agentName ? { agentName } : {}),
				status: "error",
				...(explicitDuration !== undefined
					? { durationMs: explicitDuration }
					: {}),
				...(errText !== undefined ? { error: errText } : {}),
			});
		}
	}

	return { byStepRowId, byStage };
}

function collectStepFallbackEvents(events: EventDto[]) {
	return collectStepScoped(
		events,
		"llm_fallback",
		(event, p): StepFallbackEventDto => {
			const errObj =
				p.error && typeof p.error === "object"
					? (p.error as Record<string, unknown>)
					: undefined;
			const errorCode =
				typeof p.class === "string" && p.class.length > 0
					? p.class
					: typeof errObj?.class === "string" && errObj.class.length > 0
						? errObj.class
						: typeof errObj?.code === "string" && errObj.code.length > 0
							? errObj.code
							: undefined;
			const message =
				typeof p.message === "string" && p.message.length > 0
					? p.message
					: typeof errObj?.message === "string" && errObj.message.length > 0
						? errObj.message
						: typeof p.error === "string" && p.error.length > 0
							? p.error
							: undefined;
			return {
				fromModel:
					typeof p.fromModel === "string" && p.fromModel.length > 0
						? p.fromModel
						: "unknown",
				nextModel:
					typeof p.nextModel === "string" && p.nextModel.length > 0
						? p.nextModel
						: null,
				...(typeof p.fallbackStage === "string" && p.fallbackStage.length > 0
					? { fallbackStage: p.fallbackStage }
					: {}),
				...(errorCode ? { errorCode } : {}),
				...(message ? { message } : {}),
				at: event.createdAt,
			};
		},
	);
}
