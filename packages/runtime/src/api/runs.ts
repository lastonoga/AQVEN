/**
 * Run reads (backend-gaps #7/#8/#19): RunDetail + run_golden view from the
 * persisted journal. Full access, no caps (owner rule 2026-11-23): complete
 * step IO / attempt prompt+raw+parsed / result / input remain available — but
 * through DEDICATED LAZY ENDPOINTS (perf, owner @583), never inlined into the
 * run detail. RunDetail carries lightweight metadata + {__blob} markers
 * (LazyBodyRef) so the dashboard payload stays <100KB; the studio fetches each
 * heavy body on demand (drawer open).
 *
 * Owner decisions applied: §8.7 attempts map by step_row_id, with stage /
 * stage+itemKey fallback for old NULL journal rows; §8.8 policy = real
 * resolved_policy_json shape; §8.9 cost from attempts; §8.4 errorRate vacuum
 * renders as n/a via the metric value mapping. B-reads: checks info from the
 * persisted contract snapshot; staleReasons from persisted fingerprint inputs.
 */
import path from "node:path";
import type {
	Attempt,
	CheckResult,
	Freshness,
	KpiDescriptor,
	LazyBodyRef,
	RunDetail,
	RunGoldenReport,
	Step,
	StepRetryTraceEntry,
} from "@aqven/shared";
import type { Client } from "@libsql/client";
import { probeContractSnapshot } from "../contract-snapshot";
import { bodyValue, decodeStoredBody, storedJson } from "../journal-read/dto";
import {
	collectStepToolCallTraces,
	readFullStepBody,
} from "../journal-read/inspection";
import {
	getArtifact,
	getAttemptBodies,
	getRun,
	getRunInput,
	listEvents,
	listNotes,
} from "../journal-read/model";
import { diffFingerprintInputs } from "../lifecycle";
import { readRunGoldenReport, readRunGoldenReportMeta } from "../run-golden";
import {
	type DurableReplayState,
	readDurableReplayState,
	replayDisabledReason,
} from "../ui-actions";
import {
	embedderModelOf,
	embedderOf,
	goldenStateOf,
	probeOf,
	runnableDefinitionOf,
} from "./context";
import type { ApiContext } from "./context";
import {
	contentDescriptorsOf,
	fieldRulesOf,
	identitySourceOf,
	latestDefinition,
	partitionSpecOf,
	resolvedIdentityOf,
} from "./definition";
import {
	buildStaleReasons,
	freshnessOf,
	recomputeAvailability,
} from "./freshness";
import { goldenBindingOf } from "./golden";
import {
	type RunRecord,
	deriveHeadline,
	mergeContractChecks,
	mergeContractMetrics,
	msBetween,
	parseContractChecks,
	parseContractGoldenTargets,
	parseContractMetrics,
	resolveCoverageThreshold,
	round4,
	toMetricValues,
	toRunSummary,
} from "./journal";
import { ApiError } from "./routes";
import { rgToContract } from "./run-golden-view";
import {
	enrichGenericStageFailureText,
	parseGenericStageFailureStageId,
	resolveStageFailureDetails,
} from "./stage-error-resolver";

type Row = Record<string, unknown>;
const FULL = 1_000_000;

/** Build a live lazy-body marker (object-form {__blob}, LazyBodyRef). */
function lazyRef(href: string, sizeBytes: number, field?: string): LazyBodyRef {
	return { __blob: { href, sizeBytes, ...(field ? { field } : {}) } };
}

/* ---------- run_golden persisted view + staleReasons ---------- */

export type RunGoldenView =
	| { kind: "ok"; report: RunGoldenReport; freshness: Freshness }
	| { kind: "not_computed" }
	| { kind: "unavailable"; status: string; message: string };

export async function readRunGoldenView(
	ctx: ApiContext,
	runId: string,
	probeId: string,
	runStatus?: string,
): Promise<RunGoldenView> {
	const definition = probeOf(ctx, probeId);
	const golden = await goldenStateOf(ctx, probeId);
	const result = await readRunGoldenReport(
		{
			client: ctx.client,
			runId,
			probeId,
			probes: ctx.probes,
			embedder: embedderOf(ctx, definition),
		},
		{ golden },
	);
	if (result.state === "unavailable") {
		return {
			kind: "unavailable",
			status: result.status,
			message: result.message,
		};
	}
	if (result.state === "not_computed") return { kind: "not_computed" };
	const loaded = ctx.probes.get(probeId);
	// B-read (P2): concrete staleReasons from the persisted fingerprint inputs
	// when present; evidence-based attribution only as the pre-migration fallback.
	let staleReasons: string[] | undefined;
	if (result.state === "stale") {
		const diff = result.storedInputs
			? diffFingerprintInputs(result.storedInputs, result.currentInputs)
			: [];
		staleReasons =
			diff.length > 0
				? diff
				: await buildStaleReasons(result.state, {
						computedAt: result.computedAt,
						...(loaded
							? { probeDir: path.join(ctx.probeDir, loaded.dir) }
							: {}),
						...(definition?.golden?.file
							? { goldenFile: definition.golden.file }
							: {}),
						storedEmbeddingModel: result.comparison.embeddingModel,
						currentEmbeddingModel: embedderModelOf(embedderOf(ctx, definition)),
						...(runStatus !== undefined ? { runStatus } : {}),
					});
	}
	const contentByField = contentDescriptorsOf(undefined, definition);
	const fieldRules = fieldRulesOf(
		definition?.stability,
		embedderModelOf(embedderOf(ctx, definition)),
		contentByField,
	);
	const partitionSpec = partitionSpecOf(definition?.stability);
	const identityFields =
		typeof definition?.stability?.identity === "string"
			? [definition.stability.identity]
			: undefined;
	let resolvedIdentity: string | undefined;
	let identitySource: string | undefined;
	if (definition) {
		resolvedIdentity = resolvedIdentityOf(definition.stability);
		identitySource = identitySourceOf(definition.stability);
	} else {
		const latest = await latestDefinition(ctx.client, probeId);
		const snapContract = latest?.content.contract as
			| { resolvedIdentity?: unknown; identitySource?: unknown }
			| undefined;
		if (typeof snapContract?.resolvedIdentity === "string") {
			resolvedIdentity = snapContract.resolvedIdentity;
		}
		if (typeof snapContract?.identitySource === "string") {
			identitySource = snapContract.identitySource;
		}
	}
	const report = rgToContract(
		result.comparison,
		result.state,
		result.computedAt,
		staleReasons,
		{
			fieldRules,
			clusterBy: partitionSpec?.clusterBy,
			identityFields,
			contentByField,
			resolvedIdentity,
			identitySource,
		},
	);
	return {
		kind: "ok",
		report,
		freshness: freshnessOf(
			result.state,
			result.computedAt,
			staleReasons,
			recomputeAvailability(ctx, definition?.stability),
		),
	};
}

/** Freshness-only run_golden read for the overview (owner @669/@676): the
 * meta path skips the comparison payload, the golden file and the result blob.
 * null when there is no usable persisted report (caller falls back to matrix). */
export async function runGoldenFreshnessOf(
	ctx: ApiContext,
	runId: string,
	probeId: string,
	runStatus?: string,
): Promise<Freshness | null> {
	const definition = probeOf(ctx, probeId);
	const golden = await goldenStateOf(ctx, probeId);
	const result = await readRunGoldenReportMeta(
		{
			client: ctx.client,
			runId,
			probeId,
			probes: ctx.probes,
			embedder: embedderOf(ctx, definition),
		},
		{ golden },
	);
	if (result.state === "unavailable" || result.state === "not_computed") {
		return null;
	}
	const loaded = ctx.probes.get(probeId);
	let staleReasons: string[] | undefined;
	if (result.state === "stale") {
		const diff = result.storedInputs
			? diffFingerprintInputs(result.storedInputs, result.currentInputs)
			: [];
		staleReasons =
			diff.length > 0
				? diff
				: await buildStaleReasons(result.state, {
						computedAt: result.computedAt,
						...(loaded
							? { probeDir: path.join(ctx.probeDir, loaded.dir) }
							: {}),
						...(definition?.golden?.file
							? { goldenFile: definition.golden.file }
							: {}),
						storedEmbeddingModel: result.embeddingModel,
						currentEmbeddingModel: embedderModelOf(embedderOf(ctx, definition)),
						...(runStatus !== undefined ? { runStatus } : {}),
					});
	}
	return freshnessOf(
		result.state,
		result.computedAt,
		staleReasons,
		recomputeAvailability(ctx, definition?.stability),
	);
}

/* ---------- events: text rendered from type+payload (contract {at,text}) ---------- */

export function eventText(type: string, p: Record<string, unknown>): string {
	switch (type) {
		case "run_started":
			return `run started, kind ${p.kind}`;
		case "step_started":
			return `step ${p.stepId} started`;
		case "allowed_sets": {
			/* The payload carries FULL id lists (~MBs); the event text renders
			   counts only — the full lists stay in the journal (faithful
			   display projection, Phase A convention). */
			const sets = (p.sets ?? {}) as Record<string, unknown>;
			const total = Object.values(sets).reduce(
				(sum: number, v) =>
					sum + (Array.isArray(v) ? v.length : typeof v === "number" ? v : 0),
				0,
			);
			return `allowed sets: ${Object.keys(sets).join(", ")} (${total} ids), stage ${p.stage}`;
		}
		case "run_status":
			return `run status: ${p.status}`;
		case "check":
			return `check ${p.name}: ${p.status}`;
		case "run_finished":
			return `run finished: ${p.status}`;
		case "run_progress":
			return `progress: step ${p.stepId}${typeof p.outputItems === "number" ? ` — ${p.outputItems} ${typeof p.itemsKey === "string" ? p.itemsKey : "items"} (partial)` : ""}`;
		case "llm_retry": {
			/* The persisted payload carries class + message (+ details.round
			   for repair rounds, attempt for model-layer retries) — the old
			   reason/error fields never existed, so the text rendered empty. */
			const cls = typeof p.class === "string" ? p.class : "unknown";
			const details = (p.details ?? {}) as Record<string, unknown>;
			const seq =
				typeof details.round === "number"
					? `, round ${details.round}`
					: typeof p.attempt === "number"
						? `, attempt ${p.attempt}`
						: "";
			return `LLM retry (${p.stage ?? "stage?"}, ${cls}${seq}): ${String(p.message ?? p.reason ?? p.error ?? "")}`;
		}
		case "llm_fallback": {
			const from =
				typeof p.fromModel === "string" && p.fromModel.length > 0
					? p.fromModel
					: "unknown";
			const next =
				typeof p.nextModel === "string" && p.nextModel.length > 0
					? p.nextModel
					: "none";
			const fallbackStage =
				typeof p.fallbackStage === "string" && p.fallbackStage.length > 0
					? p.fallbackStage
					: undefined;
			const stepStage =
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined;
			const errObj =
				p.error && typeof p.error === "object" && !Array.isArray(p.error)
					? (p.error as Record<string, unknown>)
					: undefined;
			const errorClass =
				typeof p.class === "string" && p.class.length > 0
					? p.class
					: typeof errObj?.class === "string" && errObj.class.length > 0
						? errObj.class
						: typeof errObj?.code === "string" && errObj.code.length > 0
							? errObj.code
							: undefined;
			const qualifiers = [
				stepStage,
				fallbackStage ? `fallbackStage=${fallbackStage}` : undefined,
				errorClass,
			].filter((value): value is string => Boolean(value));
			const detail =
				typeof p.message === "string" && p.message.length > 0
					? p.message
					: typeof errObj?.message === "string" && errObj.message.length > 0
						? errObj.message
						: typeof p.error === "string" && p.error.length > 0
							? p.error
							: "";
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			const suffix = detail ? `: ${detail}` : "";
			return `LLM fallback ${from} -> ${next}${meta}${suffix}`;
		}
		case "output_normalized":
			return `output normalized, stage ${p.stage ?? ""}`;
		case "tool_call": {
			const toolName =
				typeof p.toolName === "string" && p.toolName.length > 0
					? p.toolName
					: "unknown";
			const qualifiers = [
				typeof p.agentName === "string" && p.agentName.length > 0
					? p.agentName
					: undefined,
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined,
			].filter((value): value is string => Boolean(value));
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			return `tool call ${toolName}${meta}`;
		}
		case "tool_result": {
			const toolName =
				typeof p.toolName === "string" && p.toolName.length > 0
					? p.toolName
					: "unknown";
			const qualifiers = [
				typeof p.agentName === "string" && p.agentName.length > 0
					? p.agentName
					: undefined,
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined,
			].filter((value): value is string => Boolean(value));
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			const dur =
				typeof p.durationMs === "number" && Number.isFinite(p.durationMs)
					? ` in ${p.durationMs}ms`
					: "";
			return `tool result ${toolName}${meta}${dur}`;
		}
		case "tool_error": {
			const toolName =
				typeof p.toolName === "string" && p.toolName.length > 0
					? p.toolName
					: "unknown";
			const qualifiers = [
				typeof p.agentName === "string" && p.agentName.length > 0
					? p.agentName
					: undefined,
				typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined,
			].filter((value): value is string => Boolean(value));
			const meta = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";
			const dur =
				typeof p.durationMs === "number" && Number.isFinite(p.durationMs)
					? ` in ${p.durationMs}ms`
					: "";
			const detail =
				typeof p.error === "string" && p.error.length > 0
					? p.error
					: p.error &&
							typeof p.error === "object" &&
							typeof (p.error as { message?: unknown }).message === "string"
						? String((p.error as { message: string }).message)
						: "";
			const suffix = detail ? `: ${detail}` : "";
			return `tool error ${toolName}${meta}${dur}${suffix}`;
		}
		case "subagent_handoff": {
			const target =
				typeof p.targetAgentName === "string" && p.targetAgentName.length > 0
					? p.targetAgentName
					: typeof p.agentName === "string" && p.agentName.length > 0
						? p.agentName
						: "subagent";
			const source =
				typeof p.sourceAgentName === "string" && p.sourceAgentName.length > 0
					? p.sourceAgentName
					: undefined;
			const stage =
				typeof p.stage === "string" && p.stage.length > 0
					? ` (${p.stage})`
					: "";
			return `subagent handoff ${source ? `${source} -> ${target}` : target}${stage}`;
		}
		case "subagent_handoff_complete": {
			const target =
				typeof p.targetAgentName === "string" && p.targetAgentName.length > 0
					? p.targetAgentName
					: typeof p.agentName === "string" && p.agentName.length > 0
						? p.agentName
						: "subagent";
			const source =
				typeof p.sourceAgentName === "string" && p.sourceAgentName.length > 0
					? p.sourceAgentName
					: undefined;
			const stage =
				typeof p.stage === "string" && p.stage.length > 0
					? ` (${p.stage})`
					: "";
			return `subagent handoff complete ${source ? `${source} <- ${target}` : target}${stage}`;
		}
		default:
			return `${type}: ${JSON.stringify(p)}`;
	}
}

/* ---------- per-step retry trace (persisted llm_retry projection) ---------- */

function toRetryTraceEntry(
	event: { payload: unknown; createdAt: string },
	p: Record<string, unknown>,
): StepRetryTraceEntry {
	const positiveInt = (value: unknown): number | undefined => {
		const n = Number(value);
		return Number.isInteger(n) && n > 0 ? n : undefined;
	};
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

function collectRetryTraces(
	events: Array<{ type: string; payload: unknown; createdAt: string }>,
): {
	byStepRowId: Map<string, StepRetryTraceEntry[]>;
	byStage: Map<string, StepRetryTraceEntry[]>;
} {
	const byStepRowId = new Map<string, StepRetryTraceEntry[]>();
	const byStage = new Map<string, StepRetryTraceEntry[]>();
	for (const event of events) {
		if (event.type !== "llm_retry") continue;
		const p = (event.payload ?? {}) as Record<string, unknown>;
		const stepRowId =
			typeof p.stepRowId === "string" && p.stepRowId.length > 0
				? p.stepRowId
				: undefined;
		const stage =
			typeof p.stage === "string" && p.stage.length > 0 ? p.stage : undefined;
		if (!stepRowId && !stage) continue;
		const entry = toRetryTraceEntry(event, p);
		if (stepRowId) {
			byStepRowId.set(stepRowId, [
				...(byStepRowId.get(stepRowId) ?? []),
				entry,
			]);
		} else if (stage) {
			byStage.set(stage, [...(byStage.get(stage) ?? []), entry]);
		}
	}
	return { byStepRowId, byStage };
}

/** Compact per-step projection of the persisted llm_retry events: schema
 *  repair rounds (details.repair/round/issuesCount/issuesTop) and model-layer
 *  transport retries (attempt/maxRetries). Matches by payload.stepRowId when
 *  present, falling back to stage only on legacy events without stepRowId.
 *  Events without either stay in the full events log. */
export function retryTraceByStage(
	events: Array<{ type: string; payload: unknown; createdAt: string }>,
): Map<string, StepRetryTraceEntry[]> {
	const { byStepRowId, byStage } = collectRetryTraces(events);
	const merged = new Map<string, StepRetryTraceEntry[]>(byStepRowId);
	for (const [stage, entries] of byStage) {
		merged.set(stage, [...(merged.get(stage) ?? []), ...entries]);
	}
	return merged;
}

/* ---------- steps metadata (NO heavy body resolution — perf) ---------- */

interface StepMetaRow {
	stepRowId: string;
	stepId: string;
	stepType: string;
	parentStepRowId: string | null;
	name: string | null;
	status: string;
	error: string | null;
	superseded: boolean;
	startedAt: string;
	finishedAt: string | null;
	inputBytes: number;
	inputAbsent: boolean;
	outputBytes: number;
	outputAbsent: boolean;
}

const stepSupersededColumnCache = new WeakMap<Client, Promise<boolean>>();
const attemptSupersededColumnCache = new WeakMap<Client, Promise<boolean>>();

function hasTableColumn(
	cache: WeakMap<Client, Promise<boolean>>,
	client: Client,
	table: "steps" | "attempts",
	column: string,
): Promise<boolean> {
	let cached = cache.get(client);
	if (!cached) {
		cached = client
			.execute(`PRAGMA table_info(${table})`)
			.then((res) => res.rows.some((r) => String(r.name) === column))
			.catch(() => false);
		cache.set(client, cached);
	}
	return cached;
}

/** Lightweight step rows: metadata + body SIZES only. The stored body of a
 *  capped step is an external marker {truncated,sizeBytes,head,file}; its true
 *  full size is marker.sizeBytes (json_extract), else the stored byte length.
 *  No readFullStepBody here — the full bodies live behind the lazy io endpoint. */
async function stepMeta(client: Client, runId: string): Promise<StepMetaRow[]> {
	const hasSuperseded = await hasTableColumn(
		stepSupersededColumnCache,
		client,
		"steps",
		"superseded_by_pass_id",
	);
	const rows = (
		await client.execute({
			sql: `SELECT step_row_id, step_id, step_type, parent_step_row_id,
			             CAST(name AS BLOB) AS name, typeof(name) AS name_storage,
			             CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
			             status, started_at, finished_at,
			             ${hasSuperseded ? "superseded_by_pass_id," : "NULL AS superseded_by_pass_id,"}
			             (input_json IS NULL) AS input_absent,
			             COALESCE(octet_length(input_json), 0) AS input_stored_bytes,
			             CASE WHEN octet_length(input_json) < 16384 AND json_extract(input_json, '$.truncated') = 1
			                  THEN json_extract(input_json, '$.sizeBytes') END AS input_full_bytes,
			             (output_json IS NULL) AS output_absent,
			             COALESCE(octet_length(output_json), 0) AS output_stored_bytes,
			             CASE WHEN octet_length(output_json) < 16384 AND json_extract(output_json, '$.truncated') = 1
			                  THEN json_extract(output_json, '$.sizeBytes') END AS output_full_bytes
			      FROM steps
			      WHERE run_id = ?${hasSuperseded ? " AND (superseded_by_pass_id IS NULL OR superseded_by_pass_id NOT LIKE 'wave:%')" : ""}
			      ORDER BY started_at, step_row_id`,
			args: [runId],
		})
	).rows as unknown as Row[];
	return rows.map((row) => {
		const nameDecoded = decodeStoredBody(row.name, row.name_storage);
		const errorDecoded = decodeStoredBody(row.error, row.error_storage);
		const size = (full: unknown, stored: unknown): number =>
			Number(full ?? stored ?? 0);
		return {
			stepRowId: String(row.step_row_id),
			stepId: String(row.step_id),
			stepType: String(row.step_type),
			parentStepRowId:
				row.parent_step_row_id == null || row.parent_step_row_id === ""
					? null
					: String(row.parent_step_row_id),
			name: nameDecoded == null ? null : String(nameDecoded),
			status: String(row.status),
			error: errorDecoded == null ? null : String(errorDecoded),
			superseded:
				row.superseded_by_pass_id != null &&
				String(row.superseded_by_pass_id).length > 0,
			startedAt: String(row.started_at),
			finishedAt: row.finished_at == null ? null : String(row.finished_at),
			inputAbsent: Number(row.input_absent) === 1,
			inputBytes: size(row.input_full_bytes, row.input_stored_bytes),
			outputAbsent: Number(row.output_absent) === 1,
			outputBytes: size(row.output_full_bytes, row.output_stored_bytes),
		};
	});
}

/* ---------- attempts metadata (NO prompt/raw/parsed/messages bodies — perf) ---------- */

interface AttemptMetaRow {
	attemptId: string;
	attemptSeq: number;
	status: string;
	stepRowId: string | null;
	superseded: boolean;
	stage: string | null;
	itemKey: string | null;
	agentName: string | null;
	modelObserved: string | null;
	modelRequested: string | null;
	providerObserved: string | null;
	finishReason: string | null;
	durationMs: number | null;
	error: string | null;
	usage: {
		inputTokens?: number;
		outputTokens?: number;
		raw?: { cost?: number };
	} | null;
	errorDetails: unknown;
	promptBytes: number;
	promptAbsent: boolean;
	rawBytes: number;
	rawAbsent: boolean;
	parsedBytes: number;
	parsedAbsent: boolean;
	modelMessagesBytes: number;
	modelMessagesAbsent: boolean;
}

async function attemptMeta(
	client: Client,
	runId: string,
): Promise<AttemptMetaRow[]> {
	const hasSuperseded = await hasTableColumn(
		attemptSupersededColumnCache,
		client,
		"attempts",
		"superseded_by_pass_id",
	);
	const rows = (
		await client.execute({
			sql: `SELECT attempt_id, attempt_seq, status, step_row_id, stage, item_key,
			             ${hasSuperseded ? "superseded_by_pass_id," : "NULL AS superseded_by_pass_id,"}
			             agent_name, model_observed, model_requested, provider_observed,
			             finish_reason, duration_ms,
			             CAST(error AS BLOB) AS error, typeof(error) AS error_storage,
			             CAST(usage_json AS BLOB) AS usage_json, typeof(usage_json) AS usage_json_storage,
			             CAST(error_details_json AS BLOB) AS error_details_json,
			             typeof(error_details_json) AS error_details_json_storage,
			             (prompt IS NULL) AS prompt_absent,
			             COALESCE(octet_length(prompt), 0) AS prompt_bytes,
			             (raw_output IS NULL) AS raw_absent,
			             COALESCE(octet_length(raw_output), 0) AS raw_bytes,
			             (parsed_output IS NULL) AS parsed_absent,
			             COALESCE(octet_length(parsed_output), 0) AS parsed_bytes,
			             (model_messages IS NULL) AS model_messages_absent,
			             COALESCE(octet_length(model_messages), 0) AS model_messages_bytes
			      FROM attempts WHERE run_id = ? ORDER BY started_at, attempt_seq, attempt_id`,
			args: [runId],
		})
	).rows as unknown as Row[];
	return rows.map((row) => {
		const errorDecoded = decodeStoredBody(row.error, row.error_storage);
		return {
			attemptId: String(row.attempt_id),
			attemptSeq: Number(row.attempt_seq),
			status: String(row.status),
			stepRowId: row.step_row_id == null ? null : String(row.step_row_id),
			superseded:
				row.superseded_by_pass_id != null &&
				String(row.superseded_by_pass_id).length > 0,
			stage: row.stage == null ? null : String(row.stage),
			itemKey: row.item_key == null ? null : String(row.item_key),
			agentName:
				row.agent_name == null || row.agent_name === ""
					? null
					: String(row.agent_name),
			modelObserved:
				row.model_observed == null ? null : String(row.model_observed),
			modelRequested:
				row.model_requested == null ? null : String(row.model_requested),
			providerObserved:
				row.provider_observed == null || row.provider_observed === ""
					? null
					: String(row.provider_observed),
			finishReason:
				row.finish_reason == null ? null : String(row.finish_reason),
			durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
			error: errorDecoded == null ? null : String(errorDecoded),
			usage: storedJson(
				decodeStoredBody(row.usage_json, row.usage_json_storage),
			) as AttemptMetaRow["usage"],
			errorDetails: storedJson(
				decodeStoredBody(
					row.error_details_json,
					row.error_details_json_storage,
				),
			),
			promptAbsent: Number(row.prompt_absent) === 1,
			promptBytes: Number(row.prompt_bytes ?? 0),
			rawAbsent: Number(row.raw_absent) === 1,
			rawBytes: Number(row.raw_bytes ?? 0),
			parsedAbsent: Number(row.parsed_absent) === 1,
			parsedBytes: Number(row.parsed_bytes ?? 0),
			modelMessagesAbsent: Number(row.model_messages_absent) === 1,
			modelMessagesBytes: Number(row.model_messages_bytes ?? 0),
		};
	});
}

function attemptErrorCode(errorDetails: unknown): string {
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

function attemptOf(
	meta: AttemptMetaRow,
	runId: string,
	fallbackModel: string,
): Attempt {
	const href = `/api/runs/${runId}/attempts/${meta.attemptId}/io`;
	return {
		id: meta.attemptId,
		n: meta.attemptSeq,
		status: meta.status as Attempt["status"],
		...(meta.agentName ? { agentName: meta.agentName } : {}),
		model: meta.modelObserved ?? meta.modelRequested ?? fallbackModel,
		...(meta.providerObserved
			? { providerObserved: meta.providerObserved }
			: {}),
		costUsd: meta.usage?.raw?.cost ?? 0,
		durationMs: meta.durationMs ?? 0,
		tokensIn: meta.usage?.inputTokens ?? 0,
		tokensOut: meta.usage?.outputTokens ?? 0,
		finishReason: meta.finishReason ?? "",
		...(meta.error
			? {
					error: {
						code: attemptErrorCode(meta.errorDetails),
						message: meta.error,
						...(meta.errorDetails != null
							? { responseBody: meta.errorDetails }
							: {}),
					},
				}
			: {}),
		promptJson: meta.promptAbsent
			? null
			: lazyRef(href, meta.promptBytes, "promptJson"),
		rawJson: meta.rawAbsent ? null : lazyRef(href, meta.rawBytes, "rawJson"),
		parsedJson: meta.parsedAbsent
			? null
			: lazyRef(href, meta.parsedBytes, "parsedJson"),
		modelMessages: meta.modelMessagesAbsent
			? null
			: lazyRef(href, meta.modelMessagesBytes, "modelMessages"),
	};
}

/* ---------- KPIs / verdict ---------- */

const usd = (v: number): string => `$${v.toFixed(4)}`;
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

function runKpis(
	r: RunRecord,
	report: RunGoldenReport | null,
	coverageThreshold?: number,
): { quality: KpiDescriptor[]; process: KpiDescriptor[] } {
	const quality: KpiDescriptor[] = [
		{
			label: r.headline.label,
			value: r.headline.value ?? "n/a",
			secondary: r.headline.source,
		},
	];
	if (report) {
		quality.push({
			label: "Found from reference",
			termKey: "coverage",
			value: `${report.totals.matched}/${report.totals.golden}`,
			meter: {
				kind: "ratio",
				value: report.totals.golden
					? report.totals.matched / report.totals.golden
					: 0,
				...(coverageThreshold !== undefined
					? { threshold: coverageThreshold }
					: {}),
			},
			secondary: `${report.totals.missing} missing`,
			link: { label: "open Golden →", drawer: "golden" },
		});
		if (report.partition?.status === "ok") {
			quality.push({
				label: "Grouping agreement",
				termKey: "ari",
				value: round4(report.partition.ari),
				meter: { kind: "ari", value: report.partition.ari },
				secondary: `F1 ${round4(report.partition.f1)}`,
			});
		}
	}
	const passed = r.checks.filter((c) => c.status === "passed").length;
	quality.push({
		label: "Contract checks",
		termKey: "checks",
		value: `${passed}/${r.checks.length}`,
		meter: {
			kind: "ratio",
			value: r.checks.length > 0 ? passed / r.checks.length : 0,
		},
		secondary:
			r.checks.length === 0
				? "no checks journaled"
				: passed === r.checks.length
					? "all passed"
					: "see checks",
	});
	const process: KpiDescriptor[] = [
		{
			label: "Attempts",
			termKey: "attempts",
			value: String(r.attempts.total),
			secondary: `${r.attempts.ok}/${r.attempts.total} ok`,
		},
		{
			label: "Duration",
			termKey: "duration",
			value: secs(msBetween(r.startedAt, r.finishedAt)),
		},
		{ label: "Cost", termKey: "cost", value: usd(r.costUsd) },
		{
			label: "Tokens",
			value: `${r.tokensIn.toLocaleString("en-US")}→${r.tokensOut.toLocaleString("en-US")}`,
		},
	];
	return { quality, process };
}

function runSummaryText(
	r: RunRecord,
	report: RunGoldenReport | null,
): string | null {
	if (r.status !== "done" || !report) return null;
	const ari =
		report.partition?.status === "ok"
			? `; grouping ARI ${report.partition.ari.toFixed(3)}`
			: "";
	return `Found ${report.totals.matched} of ${report.totals.golden} reference items, ${report.totals.missing} missing${ari}; ${report.totals.runOnlyClusters} run-only clusters (${report.totals.runOnlyLinked} near-misses).`;
}

/* ---------- live progress (gap #16, read side) ---------- */

/** Determinate progress from the journaled run_progress events + real step
 *  states. pct = done/total steps (honest); partial = the latest real output
 *  item count («N items (partial)»); stepId/attempt = the active step. Only
 *  populated while the run is in progress — settled runs need no progress. */
function progressOf(
	record: RunRecord,
	steps: Step[],
	events: Array<{ type: string; payload: unknown }>,
): RunDetail["progress"] {
	if (record.status !== "running" && record.status !== "evaluating") {
		return undefined;
	}
	const flat = steps
		.filter((s) => !s.superseded)
		.flatMap((s) => [s, ...(s.children ?? []).filter((c) => !c.superseded)]);
	const total = flat.length;
	const done = flat.filter((s) => s.status !== "running").length;
	const active = flat.find((s) => s.status === "running");
	const pct = total > 0 ? Math.round((done / total) * 100) : 0;
	let partial = "";
	let stepId = active?.id ?? "";
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const ev = events[i];
		if (ev.type !== "run_progress") continue;
		const p = (ev.payload ?? {}) as {
			stepId?: unknown;
			outputItems?: unknown;
			itemsKey?: unknown;
		};
		if (typeof p.outputItems === "number") {
			const key = typeof p.itemsKey === "string" ? p.itemsKey : "items";
			partial = `${p.outputItems} ${key} (partial)`;
			if (!stepId && typeof p.stepId === "string") stepId = p.stepId;
			break;
		}
	}
	const attempt = active?.attempts.length ?? 0;
	return { pct, stepId, attempt, partial };
}

/* ---------- R76: Resume/Replay availability (same guards as UiRunController) ---------- */

/** Run-level Resume guard — mirrors UiRunController.resume(runId, false)
 *  message-for-message, so the UI tooltip and the server refusal agree. */
function resumeAvailability(
	status: string,
	durableState: DurableReplayState,
	runId: string,
): { available: boolean; disabledReason?: string } {
	if (status !== "error" && status !== "aborted") {
		return {
			available: false,
			disabledReason: `Run ${runId} is ${status}; Resume is unavailable`,
		};
	}
	if (durableState === "missing") {
		return {
			available: false,
			disabledReason:
				"Run has no durable workflow state; Resume is unavailable",
		};
	}
	if (durableState === "running") {
		return {
			available: false,
			disabledReason:
				"The source durable execution is running; use Restart for crash recovery",
		};
	}
	return { available: true };
}

interface ReplayGuard {
	graphAvailable: boolean;
	topLevelIds: Set<string>;
	durableState: DurableReplayState;
}

/** The per-step replay inputs the UiRunController.replay guard reads:
 *  definitions.graph_json of THIS run's probe_hash (top-level node ids) +
 *  the durable VoltAgent execution state. Only error/aborted runs are
 *  replay candidates — done/running payloads stay byte-identical. */
async function replayGuardOf(
	ctx: ApiContext,
	record: RunRecord,
): Promise<ReplayGuard> {
	const [runRow, definitionRow] = await Promise.all([
		ctx.client.execute({
			sql: "SELECT workflow_execution_id FROM runs WHERE run_id = ?",
			args: [record.id],
		}),
		ctx.client.execute({
			sql: "SELECT graph_json FROM definitions WHERE hash = ?",
			args: [record.probeHash],
		}),
	]);
	// The SAME durable-state read the controller's resume/replay guards use.
	const durableState = await readDurableReplayState(ctx.client, {
		workflow_execution_id: runRow.rows[0]?.workflow_execution_id ?? null,
	});
	let graph: { nodes?: Array<{ id?: unknown }> } | undefined;
	try {
		graph = JSON.parse(String(definitionRow.rows[0]?.graph_json ?? "null")) as
			| { nodes?: Array<{ id?: unknown }> }
			| undefined;
	} catch {
		graph = undefined;
	}
	return {
		graphAvailable: Array.isArray(graph?.nodes),
		topLevelIds: new Set((graph?.nodes ?? []).map((node) => String(node.id))),
		durableState,
	};
}

/* ---------- RunDetail ---------- */

const COMPOSITE_HELPER_RE = /^(.+)-(initial|finalize|result|prepare)$/;

function indexGraphNodes(nodes: Array<Record<string, unknown>>): {
	nodeById: Map<string, Record<string, unknown>>;
	graphParentById: Map<string, string>;
	compositeContainerIds: Set<string>;
} {
	const nodeById = new Map<string, Record<string, unknown>>();
	const graphParentById = new Map<string, string>();
	const compositeContainerIds = new Set<string>();
	const visit = (
		entries: Array<Record<string, unknown>>,
		parentId: string | undefined,
	): void => {
		for (const entry of entries) {
			const id = typeof entry.id === "string" ? entry.id : undefined;
			const explicitParent =
				typeof entry.parentStepId === "string" ? entry.parentStepId : parentId;
			if (id) {
				nodeById.set(id, entry);
				if (explicitParent && explicitParent !== id) {
					graphParentById.set(id, explicitParent);
					compositeContainerIds.add(explicitParent);
				}
				if (
					(Array.isArray(entry.children) && entry.children.length > 0) ||
					entry.pattern === "merge" ||
					entry.pattern === "diverge" ||
					entry.pattern === "critic-loop" ||
					entry.type === "parallel-all" ||
					entry.type === "parallel-race" ||
					entry.type === "loop" ||
					entry.type === "foreach"
				) {
					compositeContainerIds.add(id);
				}
			}
			if (Array.isArray(entry.children)) {
				visit(entry.children as Array<Record<string, unknown>>, id ?? parentId);
			}
		}
	};
	visit(nodes, undefined);
	return { nodeById, graphParentById, compositeContainerIds };
}

function directStepHierarchy(
	step: StepMetaRow,
	stepIdByRowId: Map<string, string>,
	graphParentById: Map<string, string>,
	node: Record<string, unknown> | undefined,
): { parentStepRowId?: string; parentStepId?: string; iteration?: number } {
	const loopMatch =
		step.stepType === "loop-iteration"
			? /^(.+?)\[(\d+)(?:\.\d+)?\](?:\..+)?$/.exec(step.stepId)
			: null;
	const foreachMatch =
		step.stepType === "foreach-item"
			? /^(.+?)\[([^\]]+)\](?:\..+)?$/.exec(step.stepId)
			: null;
	const parentStepRowId = step.parentStepRowId ?? undefined;
	const parentStepId =
		(parentStepRowId ? stepIdByRowId.get(parentStepRowId) : undefined) ??
		graphParentById.get(step.stepId) ??
		(loopMatch ? loopMatch[1] : undefined) ??
		(foreachMatch ? foreachMatch[1] : undefined);
	const iteration = loopMatch
		? Number(loopMatch[2])
		: typeof node?.iteration === "number" && Number.isFinite(node.iteration)
			? node.iteration
			: undefined;
	return {
		...(parentStepRowId ? { parentStepRowId } : {}),
		...(parentStepId ? { parentStepId } : {}),
		...(iteration !== undefined ? { iteration } : {}),
	};
}

/** Resolve step parent/iteration metadata, folding legacy composite helper
 *  steps (<parent>-initial/-finalize/-result/-prepare) into their container
 *  when the parent exists in the graph or among sibling step parents. */
function stepHierarchyOf(
	step: StepMetaRow,
	index: number,
	bodies: StepMetaRow[],
	stepIdByRowId: Map<string, string>,
	graphMeta: {
		graphParentById: Map<string, string>;
		compositeContainerIds: Set<string>;
	},
	siblingParentIds: Set<string>,
	node: Record<string, unknown> | undefined,
): { parentStepRowId?: string; parentStepId?: string; iteration?: number } {
	const direct = directStepHierarchy(
		step,
		stepIdByRowId,
		graphMeta.graphParentById,
		node,
	);
	if (direct.parentStepId) return direct;
	const helperMatch = COMPOSITE_HELPER_RE.exec(step.stepId);
	if (!helperMatch) return direct;
	const candidate = helperMatch[1] ?? "";
	const suffix = helperMatch[2] ?? "";
	const prevStepId = index > 0 ? bodies[index - 1]?.stepId : undefined;
	const nextStepId =
		index + 1 < bodies.length ? bodies[index + 1]?.stepId : undefined;
	const isAdjacent =
		suffix === "prepare" || suffix === "initial"
			? nextStepId === candidate
			: prevStepId === candidate;
	if (
		candidate &&
		(graphMeta.compositeContainerIds.has(candidate) ||
			siblingParentIds.has(candidate) ||
			isAdjacent)
	) {
		return { ...direct, parentStepId: candidate };
	}
	return direct;
}

/**
 * Group concurrent parallel branches (e.g. `andAll`) contiguously under their
 * parent step row via DFS pre-order while preserving original `started_at`
 * sibling ordering. Prevents parallel sibling subtrees (`zone.images` vs
 * `service.extract-batched`) from interleaving row-by-row in `StepsTable`.
 */
export function orderStepsByParentRowTree<
	T extends { stepRowId: string; parentStepRowId: string | null },
>(rows: readonly T[]): T[] {
	if (rows.length <= 2) return [...rows];
	const byRowId = new Map(rows.map((r) => [r.stepRowId, r]));
	const childrenByParent = new Map<string, T[]>();
	const roots: T[] = [];
	for (const row of rows) {
		const pid = row.parentStepRowId;
		if (pid && pid !== row.stepRowId && byRowId.has(pid)) {
			const list = childrenByParent.get(pid);
			if (list) list.push(row);
			else childrenByParent.set(pid, [row]);
		} else {
			roots.push(row);
		}
	}
	const ordered: T[] = [];
	const visited = new Set<string>();
	const visit = (node: T) => {
		if (visited.has(node.stepRowId)) return;
		visited.add(node.stepRowId);
		ordered.push(node);
		const kids = childrenByParent.get(node.stepRowId);
		if (kids) {
			for (const kid of kids) visit(kid);
		}
	};
	for (const root of roots) visit(root);
	for (const row of rows) visit(row);
	return ordered;
}

export async function runDetailOf(
	ctx: ApiContext,
	record: RunRecord,
	index?: readonly RunRecord[],
): Promise<RunDetail> {
	const summary = toRunSummary(record);
	const view = await readRunGoldenView(
		ctx,
		record.id,
		record.probeId,
		record.status,
	);
	const report = view.kind === "ok" ? view.report : null;
	const golden = await goldenBindingOf(ctx, record.probeId);

	// Historical pipeline shape: the definition snapshot registered for THIS
	// run's probe_hash (data-first per-run, not the current live graph).
	const snapshotRow = (
		await ctx.client.execute({
			sql: `SELECT CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage
			      FROM definitions WHERE hash = ?`,
			args: [record.probeHash],
		})
	).rows[0] as unknown as Row | undefined;
	const content = snapshotRow
		? (storedJson(
				decodeStoredBody(
					snapshotRow.content_json,
					snapshotRow.content_json_storage,
				),
			) as Record<string, unknown>)
		: {};
	const graphNodes =
		(content.graph as { nodes?: Array<Record<string, unknown>> } | undefined)
			?.nodes ?? [];
	const liveProbe =
		probeOf(ctx, record.probeId) ?? runnableDefinitionOf(ctx, record.probeId);
	const liveSnapshot = liveProbe ? probeContractSnapshot(liveProbe) : undefined;
	// B-read (gap #5/#7): the persisted computational contract carries the
	// checks desc/rule/threshold for THIS historical hash, enriched by live
	// contractMeta / auto-derived metadata when historical snapshots omit them.
	const parsedChecks = mergeContractChecks(
		snapshotRow ? parseContractChecks(content) : record.contractChecks,
		liveProbe,
		liveSnapshot,
	);
	const contractMetrics = mergeContractMetrics(
		snapshotRow ? parseContractMetrics(content) : record.contractMetrics,
		liveProbe,
		liveSnapshot,
	);
	const topLevelPipelineMetrics = record.pipelineRunId
		? record.metrics.filter((m) => !m.name.includes("::"))
		: [];
	const effectiveMetrics =
		record.pipelineRunId && topLevelPipelineMetrics.length > 0
			? topLevelPipelineMetrics
			: record.metrics;
	const effectiveHeadline =
		contractMetrics.length > 0
			? deriveHeadline(effectiveMetrics, contractMetrics)
			: effectiveMetrics !== record.metrics
				? deriveHeadline(effectiveMetrics)
				: record.headline;
	const effectiveRecord: RunRecord =
		effectiveHeadline !== record.headline || effectiveMetrics !== record.metrics
			? { ...record, metrics: effectiveMetrics, headline: effectiveHeadline }
			: record;
	summary.headline = effectiveHeadline;
	const text = runSummaryText(effectiveRecord, report);
	const coverageThreshold = resolveCoverageThreshold({
		goldenTargets:
			record.goldenTargets ??
			parseContractGoldenTargets(content) ??
			liveSnapshot?.goldenTargets ??
			golden.targets,
		contractChecks: parsedChecks,
	});
	const { quality, process } = runKpis(
		effectiveRecord,
		report,
		coverageThreshold,
	);

	let previousRunId: string | null = null;
	if (index) {
		const probeRuns = index.filter((run) => run.probeId === record.probeId);
		const pos = probeRuns.findIndex((run) => run.id === record.id);
		if (pos >= 0 && pos + 1 < probeRuns.length) {
			previousRunId = probeRuns[pos + 1]?.id ?? null;
		}
	} else {
		const prevRow = (
			await ctx.client.execute({
				sql: `SELECT run_id FROM runs
				      WHERE probe_id = ? AND (started_at < ? OR (started_at = ? AND run_id < ?))
				      ORDER BY started_at DESC, run_id DESC LIMIT 1`,
				args: [record.probeId, record.startedAt, record.startedAt, record.id],
			})
		).rows[0];
		if (prevRow) previousRunId = String(prevRow.run_id);
	}
	const previousShortId = previousRunId ? previousRunId.slice(0, 8) : null;

	const [notes, events, artifactRows] = await Promise.all([
		listNotes(ctx.client, record.id, FULL),
		listEvents(ctx.client, record.id, undefined, FULL),
		ctx.client.execute({
			sql: `SELECT name, COALESCE(octet_length(json), 0) AS bytes
			      FROM artifacts WHERE run_id = ? ORDER BY name`,
			args: [record.id],
		}),
	]);
	const artifactMeta = (artifactRows.rows as unknown as Row[]).map((row) => ({
		name: String(row.name),
		bytes: Number(row.bytes ?? 0),
	}));
	const rawBodies = orderStepsByParentRowTree(
		await stepMeta(ctx.client, record.id),
	);
	const attemptRows = await attemptMeta(ctx.client, record.id);
	const stepRowIdsWithAttempts = new Set<string>();
	for (const a of attemptRows) {
		if (a.stepRowId) stepRowIdsWithAttempts.add(a.stepRowId);
	}
	const genericFailureTargets: Array<{ runId: string; stageId: string }> = [];
	const topRunFailureStageId = parseGenericStageFailureStageId(record.error);
	if (topRunFailureStageId) {
		genericFailureTargets.push({
			runId: record.id,
			stageId: topRunFailureStageId,
		});
	}
	for (const step of rawBodies) {
		const stepFailureStageId = parseGenericStageFailureStageId(step.error);
		if (stepFailureStageId) {
			genericFailureTargets.push({
				runId: record.id,
				stageId: stepFailureStageId,
			});
		}
	}
	const stageFailureDetailMap = await resolveStageFailureDetails(
		ctx.client,
		genericFailureTargets,
	);
	const resolvedRunError =
		enrichGenericStageFailureText(
			record.error,
			record.id,
			stageFailureDetailMap,
		) ?? record.error;

	const bodies = rawBodies.filter((step, idx) => {
		if (
			step.status === "error" &&
			step.error === "WORKFLOW_CANCELLED" &&
			!stepRowIdsWithAttempts.has(step.stepRowId)
		) {
			const hasLaterSuccessInScope = rawBodies.some(
				(other, otherIdx) =>
					otherIdx > idx &&
					other.status === "success" &&
					(other.stepId === step.stepId ||
						(step.parentStepRowId !== null &&
							other.parentStepRowId === step.parentStepRowId)),
			);
			if (hasLaterSuccessInScope) return false;
		}
		return true;
	});
	const idCounts = new Map<string, number>();
	for (const step of bodies) {
		idCounts.set(step.stepId, (idCounts.get(step.stepId) ?? 0) + 1);
	}
	const attemptsByStepRow = new Map<string, Attempt[]>();
	const attemptsByStepId = new Map<string, Attempt[]>();
	const stepRowIds = new Set(bodies.map((step) => step.stepRowId));
	const stepIds = new Set(bodies.map((step) => step.stepId));
	const unassigned: Attempt[] = [];
	for (const meta of attemptRows) {
		const attempt = attemptOf(meta, record.id, record.modelRequested ?? "");
		if (meta.stepRowId) {
			if (stepRowIds.has(meta.stepRowId)) {
				attemptsByStepRow.set(meta.stepRowId, [
					...(attemptsByStepRow.get(meta.stepRowId) ?? []),
					attempt,
				]);
			} else if (!meta.superseded) {
				unassigned.push(attempt);
			}
			continue;
		}
		// Legacy NULL rows: preserve the old simple-stage mapping, but first
		// try the foreach/loop identity used by the SSR mapper.
		const composite =
			meta.stage && meta.itemKey != null
				? `${meta.stage}[${meta.itemKey}]`
				: null;
		const legacyStepId = [composite, meta.stage].find(
			(id): id is string => id != null && stepIds.has(id),
		);
		if (legacyStepId) {
			attemptsByStepId.set(legacyStepId, [
				...(attemptsByStepId.get(legacyStepId) ?? []),
				attempt,
			]);
		} else {
			unassigned.push(attempt);
		}
	}
	// Persisted failure cause + retry trace (additive: only steps with a
	// journaled error / llm_retry events carry the new keys).
	const { byStepRowId: retryTracesByStepRow, byStage: retryTracesByStage } =
		collectRetryTraces(events.items);
	const { byStepRowId: toolCallsByStepRow, byStage: toolCallsByStage } =
		collectStepToolCallTraces(events.items);
	const { nodeById, graphParentById, compositeContainerIds } =
		indexGraphNodes(graphNodes);
	const stepIdByRowId = new Map(bodies.map((s) => [s.stepRowId, s.stepId]));
	const siblingParentIds = new Set<string>();
	for (const step of bodies) {
		const direct = directStepHierarchy(
			step,
			stepIdByRowId,
			graphParentById,
			nodeById.get(step.stepId),
		);
		if (direct.parentStepId) siblingParentIds.add(direct.parentStepId);
	}
	// R76: Resume/Replay guards — additive, ONLY for error/aborted runs (the
	// statuses UiRunController.resume/replay accept). Done/running payloads
	// keep their exact shape.
	const replayEligible =
		record.status === "error" || record.status === "aborted";
	const replayGuard = replayEligible
		? await replayGuardOf(ctx, record)
		: undefined;
	const resume = replayGuard
		? resumeAvailability(record.status, replayGuard.durableState, record.id)
		: undefined;
	const steps: Step[] = bodies.map((step, index) => {
		const node = nodeById.get(step.stepId);
		const attempts = [
			...(attemptsByStepRow.get(step.stepRowId) ?? []),
			...(attemptsByStepId.get(step.stepId) ?? []),
		].sort((a, b) => a.n - b.n);
		const rowTrace = retryTracesByStepRow.get(step.stepRowId);
		const legacyTrace = retryTracesByStage.get(step.stepId);
		const trace =
			rowTrace && legacyTrace
				? [...rowTrace, ...legacyTrace]
				: (rowTrace ?? legacyTrace);
		const rowToolCalls = toolCallsByStepRow.get(step.stepRowId);
		const legacyToolCalls = toolCallsByStage.get(step.stepId);
		const stepToolCalls =
			rowToolCalls && legacyToolCalls
				? [...rowToolCalls, ...legacyToolCalls]
				: (rowToolCalls ?? legacyToolCalls);
		const hierarchy = stepHierarchyOf(
			step,
			index,
			bodies,
			stepIdByRowId,
			{ graphParentById, compositeContainerIds },
			siblingParentIds,
			node,
		);
		const ambiguous = (idCounts.get(step.stepId) ?? 0) > 1;
		// The SAME replayDisabledReason the controller's replay guard computes
		// (ambiguous foreach ids are not a unique failed step — stepFailed
		// false, exactly like the controller's single-row query).
		const replayReason = replayGuard
			? replayDisabledReason({
					graphAvailable: replayGuard.graphAvailable,
					topLevel: replayGuard.topLevelIds.has(step.stepId),
					stepFailed: !ambiguous && step.status === "error",
					durableState: replayGuard.durableState,
					runStatus: record.status,
				})
			: undefined;
		const href = `/api/runs/${record.id}/steps/${encodeURIComponent(step.stepId)}/io${ambiguous ? `?row=${encodeURIComponent(step.stepRowId)}` : ""}`;
		return {
			id: step.stepId,
			pattern: String(node?.pattern ?? step.stepType),
			status: step.status as Step["status"],
			purpose:
				(typeof node?.purpose === "string" && node.purpose) ||
				step.name ||
				step.stepId,
			...(attempts.length > 0 ? { llm: true } : {}),
			durationMs: msBetween(step.startedAt, step.finishedAt),
			costUsd: attempts.reduce((sum, a) => sum + a.costUsd, 0),
			attempts,
			inputJson: step.inputAbsent
				? null
				: lazyRef(href, step.inputBytes, "input"),
			outputJson: step.outputAbsent
				? null
				: lazyRef(href, step.outputBytes, "output"),
			...hierarchy,
			...(step.error
				? {
						error:
							enrichGenericStageFailureText(
								step.error,
								record.id,
								stageFailureDetailMap,
							) ?? step.error,
					}
				: {}),
			...(step.superseded ? { superseded: true } : {}),
			...(trace ? { retryTrace: trace } : {}),
			...(stepToolCalls && stepToolCalls.length > 0
				? { toolCalls: stepToolCalls }
				: {}),
			...(replayReason ? { replayDisabledReason: replayReason } : {}),
		};
	});
	if (unassigned.length > 0) {
		// Never drop genuinely unresolved attempts — surface them explicitly.
		steps.push({
			id: "(unassigned attempts)",
			pattern: "func",
			status: "success",
			purpose: "LLM attempts not linked to a journaled step",
			durationMs: unassigned.reduce((sum, a) => sum + a.durationMs, 0),
			costUsd: unassigned.reduce((sum, a) => sum + a.costUsd, 0),
			attempts: unassigned,
			inputJson: null,
			outputJson: null,
			// Not a journaled step row — never a replay target (same guard).
			...(replayGuard
				? {
						replayDisabledReason: replayDisabledReason({
							graphAvailable: replayGuard.graphAvailable,
							topLevel: false,
							stepFailed: false,
							durableState: replayGuard.durableState,
							runStatus: record.status,
						}),
					}
				: {}),
		});
	}

	// Result + input are heavy blobs → lazy markers (perf). Sizes come from the
	// SQLite record header (octet_length, zero overflow page reads).
	const resultArtifact = artifactMeta.find((a) => a.name === "result");
	const resultJson: unknown = resultArtifact
		? lazyRef(`/api/runs/${record.id}/result`, resultArtifact.bytes)
		: null;
	const inputSizeRow = (
		await ctx.client.execute({
			sql: `SELECT COALESCE(octet_length(input_json), 0) AS bytes,
			             (input_json IS NULL) AS absent
			      FROM run_inputs WHERE run_id = ?`,
			args: [record.id],
		})
	).rows[0] as unknown as Row | undefined;
	const inputJson: unknown =
		inputSizeRow && Number(inputSizeRow.absent) !== 1
			? lazyRef(`/api/runs/${record.id}/input`, Number(inputSizeRow.bytes ?? 0))
			: null;

	const checkRows = (
		await ctx.client.execute({
			sql: `SELECT name, status, CAST(details_json AS BLOB) AS details_json,
			             typeof(details_json) AS details_json_storage
			      FROM checks WHERE run_id = ? ORDER BY created_at, check_id`,
			args: [record.id],
		})
	).rows as unknown as Row[];
	const checkResults: CheckResult[] = checkRows.map((row) => {
		const name = String(row.name);
		const details = storedJson(
			decodeStoredBody(row.details_json, row.details_json_storage),
		);
		const declared = parsedChecks.find((c) => c.name === name);
		const keys =
			details && typeof details === "object"
				? Object.keys(details as object).join(", ")
				: "";
		const info = declared
			? {
					name,
					desc: typeof declared.desc === "string" ? declared.desc : "",
					rule: typeof declared.rule === "string" ? declared.rule : "",
					threshold:
						typeof declared.threshold === "string" ? declared.threshold : "",
					details: keys,
				}
			: {
					name,
					desc: "Check contract (desc/rule/threshold) is not persisted in this definition snapshot — backend gap #5/#7. Status and details are real journal data.",
					rule: "not persisted (probe code)",
					threshold: "not persisted (probe code)",
					details: keys,
				};
		return {
			name,
			status: String(row.status) as CheckResult["status"],
			info,
			...(details !== undefined && details !== null ? { details } : {}),
		};
	});

	const freshness: Freshness | null =
		view.kind === "ok"
			? view.freshness
			: record.status === "done" && golden.bound
				? {
						state: "not_computed",
						recompute: recomputeAvailability(ctx, liveProbe?.stability),
					}
				: null;

	const headlineVerdict =
		record.status === "done"
			? {
					tone: "success" as const,
					sentence: text
						? `Run completed successfully: ${text}`
						: summary.headline.value == null
							? "Run completed successfully; no numeric headline metric recorded."
							: `Run completed successfully: ${summary.headline.label} ${summary.headline.value}.`,
				}
			: record.status === "error"
				? {
						tone: "error" as const,
						sentence: `Run failed: ${resolvedRunError ?? "model call error"}. Partial data, no verdict.`,
					}
				: record.status === "running" || record.status === "evaluating"
					? {
							tone: "info" as const,
							sentence: "Run in progress. No verdict yet.",
						}
					: record.status === "suspended"
						? {
								tone: "warning" as const,
								sentence: record.suspension?.reason
									? `Human review required: ${record.suspension.reason}`
									: "Run suspended awaiting human decision.",
							}
						: {
								tone: "error" as const,
								sentence: resolvedRunError
									? `Run aborted: ${resolvedRunError}. Partial result saved.`
									: "Run aborted. Partial result saved.",
							};

	return {
		...summary,
		...(record.modelRequested ? { model: record.modelRequested } : {}),
		...(record.suspension ? { suspension: record.suspension } : {}),
		...(record.pipelineRunId && record.pipelineId && record.itemKey
			? {
					pipeline: {
						pipelineRunId: record.pipelineRunId,
						pipelineId: record.pipelineId,
						itemKey: record.itemKey,
						...(record.itemLabel ? { itemLabel: record.itemLabel } : {}),
					},
				}
			: {}),
		previousRunId,
		previousShortId,
		freshness,
		golden,
		headlineVerdict,
		summary: text,
		qualityKpis: record.status === "done" ? quality : [],
		processKpis: process,
		metrics: toMetricValues(effectiveRecord.metrics, contractMetrics),
		checkResults,
		steps,
		resultJson,
		inputJson,
		files: artifactMeta.map((artifact) => artifact.name),
		notes: notes.items.map((note) => ({
			kind: note.kind as RunDetail["notes"][number]["kind"],
			text: note.text,
			at: note.createdAt,
		})),
		events: events.items.map((event) => ({
			at: event.createdAt,
			text: eventText(
				event.type,
				(event.payload ?? {}) as Record<string, unknown>,
			),
			type: event.type,
			payload: event.payload,
		})),
		policy: ((await getRun(ctx.client, record.id)).policy ?? {
			concurrency: "",
			concurrencyLimit: 0,
			maxRetries: 0,
			retry: "",
		}) as RunDetail["policy"],
		goldenReport: report,
		progress: progressOf(
			record,
			steps,
			events.items.map((e) => ({ type: e.type, payload: e.payload })),
		),
		...(resume ? { resume } : {}),
	};
}

/* ---------- lazy body endpoints (perf, owner @583) ---------- */

/** Full step IO (input + output), resolving external-marker bodies through
 *  readFullStepBody. Resolves by step_id (unique within the run) or by the
 *  explicit step_row_id (?row=) when a step_id repeats (foreach items). */
export async function stepIoOf(
	ctx: ApiContext,
	record: RunRecord,
	stepId: string,
	row?: string,
): Promise<{
	stepId: string;
	stepRowId: string;
	input: unknown;
	output: unknown;
}> {
	const rows = (
		await ctx.client.execute({
			sql: `SELECT step_row_id, step_id,
			             CAST(input_json AS BLOB) AS input_json, typeof(input_json) AS input_json_storage,
			             CAST(output_json AS BLOB) AS output_json, typeof(output_json) AS output_json_storage
			      FROM steps WHERE run_id = ? AND ${row ? "step_row_id = ?" : "step_id = ?"}
			      ORDER BY started_at, step_row_id`,
			args: [record.id, row ?? stepId],
		})
	).rows as unknown as Row[];
	if (rows.length === 0) {
		throw new ApiError(
			404,
			`Step "${row ?? stepId}" not found in run ${record.id}`,
		);
	}
	if (rows.length > 1) {
		throw new ApiError(
			400,
			`Step id "${stepId}" is ambiguous (${rows.length} rows); pass ?row=<stepRowId>`,
		);
	}
	const step = rows[0] as Row;
	const decode = async (value: unknown): Promise<unknown> => {
		if (value === null || value === undefined) return null;
		try {
			const full = await readFullStepBody(
				String(step.step_row_id),
				value,
				record.probeId,
			);
			return bodyValue(full, true);
		} catch {
			return null; // marker file unavailable — honest null, never a fake body
		}
	};
	return {
		stepId: String(step.step_id),
		stepRowId: String(step.step_row_id),
		input: await decode(step.input_json),
		output: await decode(step.output_json),
	};
}

/** Full attempt bodies (prompt / raw / parsed / input / modelMessages). */
export async function attemptIoOf(
	ctx: ApiContext,
	record: RunRecord,
	attemptId: string,
): Promise<Record<string, unknown>> {
	const owner = (
		await ctx.client.execute({
			sql: "SELECT run_id FROM attempts WHERE attempt_id = ?",
			args: [attemptId],
		})
	).rows[0];
	if (!owner) throw new ApiError(404, `Attempt "${attemptId}" not found`);
	if (String(owner.run_id) !== record.id) {
		throw new ApiError(
			400,
			`Attempt ${attemptId} belongs to run ${String(owner.run_id)}, not ${record.id}`,
		);
	}
	const bodies = await getAttemptBodies(ctx.client, attemptId);
	const promptRaw = bodies.prompt;
	let promptJson: unknown = null;
	if (typeof promptRaw === "string") {
		try {
			promptJson = JSON.parse(promptRaw);
		} catch {
			promptJson = promptRaw;
		}
	}
	return {
		attemptId,
		promptJson,
		rawJson: storedJson(bodies.raw_output),
		parsedJson: storedJson(bodies.parsed_output),
		inputJson: storedJson(bodies.input_json),
		modelMessages: storedJson(bodies.model_messages),
	};
}

/** Full result artifact JSON. */
export async function runResultOf(
	ctx: ApiContext,
	record: RunRecord,
): Promise<unknown> {
	try {
		const artifact = await getArtifact(ctx.client, record.id, "result");
		return bodyValue(artifact.raw, true);
	} catch {
		throw new ApiError(404, `Run ${record.id} has no result artifact`);
	}
}

/** Full journaled run input JSON. */
export async function runInputOf(
	ctx: ApiContext,
	record: RunRecord,
): Promise<unknown> {
	try {
		return (await getRunInput(ctx.client, record.id)).value;
	} catch {
		throw new ApiError(404, `Run ${record.id} has no journaled input`);
	}
}
