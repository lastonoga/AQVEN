import { TextDecoder } from "node:util";
import type { StabilityReportState } from "@aqven/db";
import type { StepRetryTraceEntry, StepToolCallTrace } from "@aqven/shared";
import type {
	RunGoldenComparisonDto,
	RunGoldenDeriveStatus,
} from "../run-golden";

export const JOURNAL_DTO_SCHEMA_VERSION = 1 as const;

/** --golden when the comparison cannot be derived for this run. */
export interface RunGoldenUnavailableDto {
	status: Exclude<RunGoldenDeriveStatus, "ok">;
	message: string;
}

/** --golden read of the persisted run-vs-golden report (owner 2026-11-24:
 * same storage model as matrix reports; reads never recompute). States derive
 * from STABILITY_REPORT_STATES, never literals. */
export type RunGoldenReportDto =
	| {
			state: Extract<StabilityReportState, "not_computed">;
			recomputeCommand: string;
	  }
	| {
			state: Extract<StabilityReportState, "fresh" | "stale">;
			comparison: RunGoldenComparisonDto;
			computedAt: string;
			recomputeCommand: string;
	  };

export interface PageDto {
	limit: number;
	offset?: number;
	returned: number;
	hasMore: boolean;
}

export interface CollectionDto<T> {
	items: T[];
	page: PageDto;
}

export interface JsonEnvelope<T> {
	schemaVersion: typeof JOURNAL_DTO_SCHEMA_VERSION;
	data: T;
	page: PageDto | null;
}

export interface BodyDescriptor {
	absent: boolean;
	bytes: number;
	/** null means that the body is plain text rather than a JSON column. */
	jsonValid: boolean | null;
}

export interface RunSummaryDto {
	runId: string;
	probeId: string;
	probeHash: string;
	kind: string;
	status: string;
	datasetRef: string;
	inputHash: string;
	matrixId: string | null;
	variant: unknown;
	modelRequested: string | null;
	startedAt: string;
	finishedAt: string | null;
}

export interface StepDto {
	stepRowId: string;
	stepId: string;
	stepType: string;
	name: string | null;
	parentStepRowId: string | null;
	status: string;
	startedAt: string;
	finishedAt: string | null;
	error: string | null;
	input: BodyDescriptor;
	output: BodyDescriptor;
}

export interface AttemptMetadataDto {
	attemptId: string;
	runId: string;
	stepRowId: string | null;
	stage: string | null;
	itemKey: string | null;
	agentName: string | null;
	modelRequested: string | null;
	modelObserved: string | null;
	providerObserved: string | null;
	attemptSeq: number;
	status: string;
	finishReason: string | null;
	startedAt: string;
	durationMs: number | null;
	error: string | null;
	raw: BodyDescriptor;
	parsed: BodyDescriptor;
}

export interface CheckDto {
	checkId: string;
	name: string;
	status: string;
	details: unknown;
	createdAt: string;
}

export interface MetricDto {
	name: string;
	value: unknown;
}

export interface NoteDto {
	noteId: string;
	kind: string;
	text: string;
	createdAt: string;
}

export interface ArtifactDescriptorDto {
	name: string;
	createdAt: string;
	body: BodyDescriptor;
}

export interface EventDto {
	eventId: number;
	type: string;
	payload: unknown;
	createdAt: string;
}

export interface RunDetailDto extends RunSummaryDto {
	gitSha: string | null;
	policy: unknown;
	lineage: {
		workflowExecutionId: string | null;
		resumedFrom: string | null;
		replayFromStep: string | null;
	};
	stats: unknown;
	error: string | null;
	steps?: CollectionDto<StepDto>;
	attempts?: CollectionDto<AttemptMetadataDto>;
	checks?: CollectionDto<CheckDto>;
	metrics?: CollectionDto<MetricDto>;
	notes?: CollectionDto<NoteDto>;
	artifacts?: CollectionDto<ArtifactDescriptorDto>;
	result?: unknown;
	input?: unknown;
	events?: CollectionDto<EventDto>;
	/** --golden: run-vs-golden comparison from the persisted report
	 * (run-golden.ts, single source shared with the run page Golden tab),
	 * or the reason it is unavailable for this run. */
	golden?: RunGoldenReportDto | RunGoldenUnavailableDto;
	trace?: RunTraceDto;
	out?: OutDto;
}

export interface AttemptDetailDto extends AttemptMetadataDto {
	input: BodyDescriptor;
	prompt: BodyDescriptor;
	messages: BodyDescriptor;
	errorDetails: BodyDescriptor;
	usage: BodyDescriptor;
	inputBody?: unknown;
	promptBody?: unknown;
	messagesBody?: unknown;
	rawBody?: unknown;
	parsedBody?: unknown;
	errorDetailsBody?: unknown;
	usageBody?: unknown;
	out?: OutDto;
}

export interface ArtifactDto {
	runId: string;
	name: string;
	createdAt: string;
	body: BodyDescriptor;
	value?: unknown;
	out?: OutDto;
}

export interface MatrixSummaryDto {
	matrixId: string;
	probeIds: string[];
	runCount: number;
	firstStartedAt: string;
	lastStartedAt: string;
	report: {
		fingerprint: string;
		computedAt: string;
	} | null;
}

export interface MatrixDetailDto extends Omit<MatrixSummaryDto, "report"> {
	reportState: string;
	reportStateReason?: string;
	recomputeCommand: string | null;
	storedReport?: {
		fingerprint: string;
		computedAt: string;
		currentFingerprint: string | null;
	};
	runs?: CollectionDto<RunSummaryDto>;
	infra?: unknown;
	report?: unknown;
	goldenReport?: unknown;
	items?: unknown;
	itemsPage?: PageDto;
}

export interface GoldenSetDto {
	goldenId: string;
	name: string;
	version: number;
	status: string;
	createdAt: string;
	itemsCount: number;
}

export interface GoldenSourceVerdictDto {
	verdictId: string;
	verdict: string;
	targetKind: string;
	targetKey: string;
	candidate: unknown;
	correction: unknown;
	rationale: string | null;
	createdAt: string;
	run: {
		runId: string;
		probeId: string;
		probeHash: string;
		status: string;
		startedAt: string;
	} | null;
}

export interface GoldenItemDto {
	itemKey: string;
	payload: unknown;
	sourceVerdict: GoldenSourceVerdictDto | null;
}

export interface GoldenSetDetailDto extends GoldenSetDto {
	items?: CollectionDto<GoldenItemDto>;
	out?: OutDto;
}

export interface VerdictDto {
	verdictId: string;
	targetKind: string;
	targetKey: string;
	runId: string | null;
	verdict: string;
	candidate: unknown;
	correction: unknown;
	rationale: string | null;
	createdAt: string;
}

export interface DefinitionDto {
	hash: string;
	kind: string;
	id: string;
	version: string;
	createdAt: string;
	contentDescriptor: BodyDescriptor;
	graphDescriptor: BodyDescriptor;
}

export interface DefinitionDetailDto extends DefinitionDto {
	content?: unknown;
	graph?: unknown;
	out?: OutDto;
}

export interface DefinitionDiffEntry {
	path: string;
	kind: "added" | "removed" | "changed";
	before?: unknown;
	after?: unknown;
}

export interface DefinitionDiffDto {
	a: DefinitionDto;
	b: DefinitionDto;
	changes: DefinitionDiffEntry[];
	text: string;
	truncated: boolean;
}

export interface StepErrorDto {
	code: string;
	message: string;
}

export interface StepAttemptDto {
	attemptId: string;
	runId: string;
	stepRowId: string | null;
	stage: string | null;
	itemKey: string | null;
	agentName: string | null;
	modelRequested: string | null;
	modelObserved: string | null;
	providerObserved: string | null;
	attemptSeq: number;
	status: string;
	finishReason: string | null;
	startedAt: string;
	durationMs: number | null;
	costUsd: number | null;
	tokensIn: number | null;
	tokensOut: number | null;
	error: StepErrorDto | null;
	raw: BodyDescriptor;
	parsed: BodyDescriptor;
}

export interface StepFallbackEventDto {
	fromModel: string;
	nextModel: string | null;
	fallbackStage?: string;
	errorCode?: string;
	message?: string;
	at: string;
}

export interface StepDetailDto extends StepDto {
	runId: string;
	parentStepId?: string;
	iteration?: number;
	retryTrace?: StepRetryTraceEntry[];
	toolCalls?: StepToolCallTrace[];
	fallbackEvents?: StepFallbackEventDto[];
	attempts?: StepAttemptDto[];
	inputBody?: unknown;
	outputBody?: unknown;
	out?: OutDto;
}

export interface RunTraceStepNodeDto {
	stepRowId: string;
	stepId: string;
	stepType: string;
	name: string | null;
	parentStepRowId: string | null;
	parentStepId?: string;
	iteration?: number;
	status: string;
	startedAt: string;
	finishedAt: string | null;
	durationMs: number | null;
	costUsd: number;
	error: string | null;
	errorCodes: string[];
	attemptCount: number;
	attempts?: StepAttemptDto[];
	retryTrace?: StepRetryTraceEntry[];
	toolCalls?: StepToolCallTrace[];
	fallbackEvents?: StepFallbackEventDto[];
	input: BodyDescriptor;
	output: BodyDescriptor;
	children: RunTraceStepNodeDto[];
}

export interface RunTraceDto {
	runId: string;
	probeId: string;
	probeHash: string;
	status: string;
	startedAt: string;
	finishedAt: string | null;
	durationMs: number | null;
	totalCostUsd: number;
	stepCount: number;
	attemptCount: number;
	retryCount: number;
	fallbackCount: number;
	error: string | null;
	steps: RunTraceStepNodeDto[];
	stepsPage?: PageDto;
	unassignedAttempts: StepAttemptDto[];
	keyEvents: EventDto[];
}

export interface DbInfoDto {
	schemaVersion: number;
	userVersion: number;
	journalMode: string;
	counts?: Record<string, number>;
}

export interface FinalizeDto {
	runId: string;
	orphaned: true;
	reason: string;
	applied: boolean;
	previousStatus: string;
	wouldUpdate: {
		run: boolean;
		attemptIds: string[];
		stepIds: string[];
	};
	auditEvent: {
		type: "run_orphaned_finalized";
	};
}

export interface OutDto {
	path: string;
	bytes: number;
	sha256: string;
}

export function bodyDescriptor(value: unknown, json: boolean): BodyDescriptor {
	if (value === null || value === undefined) {
		return { absent: true, bytes: 0, jsonValid: null };
	}
	let jsonValid: boolean | null = null;
	if (json) {
		try {
			parseJsonBody(value);
			jsonValid = true;
		} catch {
			jsonValid = false;
		}
	}
	return {
		absent: false,
		bytes: bodyBytes(value).length,
		jsonValid,
	};
}

/** Exact stored bytes for --out; ordinary TEXT follows the UTF-8 contract. */
export function bodyBytes(value: unknown): Buffer {
	if (Buffer.isBuffer(value)) return value;
	if (value instanceof ArrayBuffer) return Buffer.from(value);
	if (ArrayBuffer.isView(value)) {
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	}
	return Buffer.from(String(value), "utf8");
}

export function bodyText(value: unknown): string {
	return typeof value === "string" ? value : bodyBytes(value).toString("utf8");
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** CAST(... AS BLOB) avoids native driver UTF-8 panics; restore only valid TEXT. */
export function decodeStoredBody(value: unknown, storage: unknown): unknown {
	if (storage !== "text" || value === null || value === undefined) return value;
	const bytes = bodyBytes(value);
	try {
		return UTF8_DECODER.decode(bytes);
	} catch {
		return bytes;
	}
}

function isBinaryBody(value: unknown): boolean {
	return (
		value instanceof ArrayBuffer ||
		ArrayBuffer.isView(value) ||
		Buffer.isBuffer(value)
	);
}

/** JSON representation of a selected body; binary legacy values stay lossless. */
export function bodyValue(value: unknown, json: boolean): unknown {
	if (isBinaryBody(value)) {
		if (json) {
			try {
				return parseJsonBody(value);
			} catch {
				// Non-UTF8/non-JSON bodies need a lossless representation instead.
			}
		}
		return { encoding: "base64", data: bodyBytes(value).toString("base64") };
	}
	return json ? storedJson(value) : bodyText(value);
}

/** Stored JSON remains inspectable even when a legacy row is malformed. */
export function storedJson(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	try {
		return parseJsonBody(value);
	} catch {
		if (isBinaryBody(value)) {
			return {
				jsonValid: false,
				encoding: "base64",
				data: bodyBytes(value).toString("base64"),
			};
		}
		return { jsonValid: false, raw: bodyText(value) };
	}
}

function parseJsonBody(value: unknown): unknown {
	const text = isBinaryBody(value)
		? UTF8_DECODER.decode(bodyBytes(value))
		: bodyText(value);
	return JSON.parse(text) as unknown;
}

export function collection<T>(
	items: T[],
	limit: number,
	hasMore: boolean,
	offset?: number,
): CollectionDto<T> {
	return {
		items,
		page: {
			limit,
			...(offset !== undefined && offset > 0 ? { offset } : {}),
			returned: items.length,
			hasMore,
		},
	};
}

export function envelope<T>(
	data: T,
	page: PageDto | null = null,
): JsonEnvelope<T> {
	return { schemaVersion: JOURNAL_DTO_SCHEMA_VERSION, data, page };
}
