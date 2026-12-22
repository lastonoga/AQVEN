import { createHash, randomBytes } from "node:crypto";
import { AqvenError } from "@aqven/core";
import { createPlatformReadDb } from "@aqven/db";
import {
	ATTEMPT_STATUSES,
	BATCH_JOB_STATUSES,
	RUN_KINDS,
	RUN_STATUSES,
} from "@aqven/db";
import {
	type CallToolResult,
	McpServer,
	acceptedContent,
	createRequestStateCodec,
	inputRequired,
	inputResponse,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
	evaluatePipelineBatchReadiness,
	listBatchJobsOf,
	syncBatchesViaApi,
} from "../api/batches";
import { type ApiContext, closeApiContext } from "../api/context";
import {
	pipelineDetailOf,
	pipelineRunDetailOf,
	pipelineSummariesOf,
} from "../api/pipelines";
import { loadAqvenConfig } from "../config";
import { McpProtocolError } from "../errors";
import { withHotImportScope } from "../hot-import";
import { executeJournalCommand } from "../journal-read";
import type { JournalCommand, JournalCommandArgs } from "../journal-read";
import type { FinalizeDto, JsonEnvelope } from "../journal-read/dto";
import { envelope } from "../journal-read/dto";
import { JournalCliError } from "../journal-read/errors";
import {
	discoverPipelines,
	exportPipelineRunToDirectory,
	readPipelineRunResults,
	resolvePipelinesDir,
	validatePipelineDefinition,
} from "../pipeline";
import { discoverProbes } from "../registry";
import { AmbiguousEntityIdError } from "../repositories";
import {
	readMatrixCompare,
	readMatrixSlices,
	readProbeHistory,
	readRunCompare,
	readRunConclude,
	readRunGoldenSlice,
	readStepQuery,
	writeRunNote,
} from "./analytics";
import {
	readArtifactContent,
	readAttemptContent,
	readMatrixContent,
	readProbeValidation,
	readRunTrace,
	readStepContent,
	readStepInspection,
} from "./content";

export interface PlatformMcpServerOptions {
	dbUrl?: string;
	enableFinalize?: boolean;
	probesDir?: string;
	cwd?: string;
}

interface FinalizeApprovalState {
	runId: string;
	reason: string;
	planHash: string;
}

const READ_ONLY = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

const LIST_LIMIT = 100;
const DETAIL_LIMIT = 100;
const CHUNK_LIMIT = 32 * 1024;
const MAX_SUMMARY_RESPONSE_BYTES = 128 * 1024;

class McpToolError extends AqvenError {
	declare readonly code: "response_too_large" | "approval_declined";
}

const listLimit = z.number().int().min(1).max(LIST_LIMIT).default(25);
const detailLimit = z.number().int().min(1).max(DETAIL_LIMIT).default(50);
const chunkLimit = z
	.number()
	.int()
	.min(1)
	.max(CHUNK_LIMIT)
	.default(16 * 1024);
const chunkOffset = z.number().int().min(0).default(0);
const boundedText = z.string().min(1).max(1024);

const runSelectors = z
	.array(
		z.enum([
			"steps",
			"attempts",
			"checks",
			"metrics",
			"notes",
			"artifacts",
			"events",
			"golden",
		]),
	)
	.max(8)
	.default([]);

const goldenSliceEnum = z
	.enum([
		"summary",
		"missing",
		"runOnly",
		"matched",
		"fields",
		"partition",
		"confusion",
	])
	.default("summary");

const matrixSelectors = z
	.array(
		z.enum([
			"runs",
			"infra",
			"report",
			"items",
			"summary",
			"metrics",
			"flaky",
			"intraRunSplits",
		]),
	)
	.max(8)
	.default([]);

const chunkEncoding = z.enum(["base64", "utf8"]).default("base64");

const attemptContentSchema = z
	.object({
		attemptId: boundedText,
		field: z.enum([
			"input",
			"prompt",
			"messages",
			"raw",
			"parsed",
			"errorDetails",
			"usage",
		]),
		offset: chunkOffset,
		limit: chunkLimit,
		encoding: chunkEncoding,
		jsonPath: boundedText.optional(),
	})
	.strict();

const finalizeApprovalSchema = z.object({ confirm: z.boolean() });

const artifactSchema = z
	.object({
		runId: boundedText,
		name: boundedText,
		offset: chunkOffset,
		limit: z.number().int().min(1).max(CHUNK_LIMIT).optional(),
		encoding: chunkEncoding,
		jsonPath: boundedText.optional(),
	})
	.strict();

const stepGetSchema = z
	.object({
		step: boundedText,
		runId: boundedText.optional(),
		includeAttempts: z.boolean().default(true),
		previewBytes: z.number().int().min(0).max(4096).default(512),
	})
	.strict();

const stepContentSchema = z
	.object({
		runId: boundedText.optional(),
		step: boundedText,
		part: z.enum(["input", "output", "attempts"]),
		offset: chunkOffset,
		limit: chunkLimit,
		encoding: chunkEncoding,
		jsonPath: boundedText.optional(),
	})
	.strict();

const runTraceSchema = z
	.object({
		runId: boundedText,
		includeAttempts: z.boolean().default(true),
		limit: z.number().int().min(1).max(500).default(200),
		offset: chunkOffset,
	})
	.strict();

const matrixContentSchema = z
	.object({
		matrixId: boundedText,
		part: z
			.enum(["full", "report", "goldenReport", "items", "betweenValues"])
			.default("full"),
		byteOffset: chunkOffset,
		maxBytes: chunkLimit,
		encoding: chunkEncoding,
		jsonPath: boundedText.optional(),
	})
	.strict();

const runConcludeSchema = z
	.object({
		runId: boundedText,
		failedLimit: z.number().int().min(1).max(50).default(10),
		goldenLimit: z.number().int().min(1).max(100).default(25),
	})
	.strict();

const runCompareSchema = z
	.object({
		runA: boundedText,
		runB: boundedText,
		limit: detailLimit,
		offset: chunkOffset,
	})
	.strict();

const matrixCompareSchema = z
	.object({
		matrixA: boundedText,
		matrixB: boundedText,
	})
	.strict();

const stepQuerySchema = z
	.object({
		runId: boundedText.optional(),
		matrixId: boundedText.optional(),
		stepId: boundedText.optional(),
		part: z.enum(["input", "output"]).default("output"),
		jsonPath: boundedText.optional(),
		match: boundedText.optional(),
		fields: z.array(boundedText).max(30).optional(),
		limit: detailLimit,
		offset: chunkOffset,
	})
	.strict();

const historySchema = z
	.object({
		probeId: boundedText,
		limit: listLimit,
		offset: chunkOffset,
	})
	.strict();

const noteAddSchema = z
	.object({
		runId: boundedText,
		text: z.string().min(1).max(4000),
		kind: z.enum(["human", "auto"]).default("auto"),
	})
	.strict();

const probeValidateSchema = z
	.object({
		probeId: boundedText,
		checkGoldenSet: z.boolean().default(true),
	})
	.strict();

export function createPlatformMcpServer(
	options: PlatformMcpServerOptions = {},
): McpServer {
	const approvalStateCodec = options.enableFinalize
		? createRequestStateCodec({ key: randomBytes(32), ttlSeconds: 600 })
		: undefined;
	const server = new McpServer(
		{ name: "aqven-journal", version: "1.0.0" },
		{
			maxToolInputElements: 100,
			...(approvalStateCodec
				? { requestState: { verify: approvalStateCodec.verify } }
				: {}),
		},
	);

	server.registerTool(
		"aqven_runs_list",
		{
			description:
				"List journal runs with deterministic pagination and compact DTOs.",
			inputSchema: z
				.object({
					probe: boundedText.optional(),
					matrix: boundedText.optional(),
					matrixOnly: z.boolean().default(false),
					statuses: z
						.array(z.enum(RUN_STATUSES))
						.max(RUN_STATUSES.length)
						.optional(),
					kind: z.enum(RUN_KINDS).optional(),
					dataset: boundedText.optional(),
					hash: boundedText.optional(),
					since: boundedText.optional(),
					limit: listLimit,
					offset: chunkOffset,
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({
			probe,
			matrix,
			matrixOnly,
			statuses,
			kind,
			dataset,
			hash,
			since,
			limit,
			offset,
		}) =>
			handleEnvelope(async () => {
				if (matrixOnly && matrix !== undefined) {
					throw new JournalCliError(
						"invalid_argument",
						"matrixOnly cannot be combined with a matrix id",
					);
				}
				const flags = new Map<string, string>([
					["--limit", String(limit)],
					...(offset > 0 ? ([["--offset", String(offset)]] as const) : []),
				]);
				setFlag(flags, "--probe", probe);
				setFlag(flags, "--status", statuses?.join(","));
				setFlag(flags, "--kind", kind);
				setFlag(flags, "--dataset", dataset);
				setFlag(flags, "--hash", hash);
				setFlag(flags, "--since", since);
				return readJournal("runs", [], flags, options.dbUrl, {
					matrixId: matrix,
					matrixOnly,
				});
			}),
	);

	server.registerTool(
		"aqven_run_get",
		{
			description:
				"Get a run by id/prefix. Selectors add compact collections (including persisted 'golden' eval slices); bodies stay as descriptors.",
			inputSchema: z
				.object({
					runId: boundedText,
					selectors: runSelectors,
					goldenSlice: goldenSliceEnum,
					attemptStatuses: z
						.array(z.enum(ATTEMPT_STATUSES))
						.max(ATTEMPT_STATUSES.length)
						.optional(),
					item: boundedText.optional(),
					stage: boundedText.optional(),
					eventTypes: z.array(boundedText).max(20).optional(),
					limit: detailLimit,
					offset: chunkOffset,
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({
			runId,
			selectors,
			goldenSlice,
			attemptStatuses,
			item,
			stage,
			eventTypes,
			limit,
			offset,
		}) =>
			handleEnvelope(async () => {
				const flags = new Map<string, string>([
					["--limit", String(limit)],
					...(offset > 0 ? ([["--offset", String(offset)]] as const) : []),
				]);
				const wantsGolden = selectors.includes("golden");
				for (const selector of selectors) {
					if (selector !== "golden") {
						flags.set(`--${selector}`, "true");
					}
				}
				setFlag(flags, "--attempt-status", attemptStatuses?.join(","));
				setFlag(flags, "--item", item);
				setFlag(flags, "--stage", stage);
				setFlag(flags, "--event-type", eventTypes?.join(","));
				const result = await readJournal<JsonEnvelope<Record<string, unknown>>>(
					"run",
					[runId],
					flags,
					options.dbUrl,
				);
				if (wantsGolden) {
					const golden = await readRunGoldenSlice({
						dbUrl: options.dbUrl,
						runId,
						slice: goldenSlice,
						limit,
						offset,
					});
					result.data = { ...result.data, golden };
				}
				return result;
			}),
	);

	server.registerTool(
		"aqven_run_conclude",
		{
			description:
				"Consolidated 1-call run conclusion kit: metadata, checks, metrics, delta vs previous run, persisted Golden eval summary + missing/runOnly/moved slices, attempts/runaway stats, per-step rollup, and notes.",
			inputSchema: runConcludeSchema,
			annotations: READ_ONLY,
		},
		async ({ runId, failedLimit, goldenLimit }) =>
			handleEnvelope(() =>
				readRunConclude({
					dbUrl: options.dbUrl,
					probesDir: options.probesDir,
					runId,
					failedLimit,
					goldenLimit,
				}),
			),
	);

	server.registerTool(
		"aqven_run_compare",
		{
			description:
				"Side-by-side comparison of two runs across metrics deltas, check flips, per-step duration/cost diffs, and persisted Golden eval diffs (newlyMatched, newlyMissing, partition ARI/F1).",
			inputSchema: runCompareSchema,
			annotations: READ_ONLY,
		},
		async ({ runA, runB, limit, offset }) =>
			handleEnvelope(() =>
				readRunCompare({
					dbUrl: options.dbUrl,
					probesDir: options.probesDir,
					runA,
					runB,
					limit,
					offset,
				}),
			),
	);

	server.registerTool(
		"aqven_attempt_get",
		{
			description:
				"Get attempt metadata and body descriptors, never full prompt/messages/raw bodies.",
			inputSchema: z.object({ attemptId: boundedText }).strict(),
			annotations: READ_ONLY,
		},
		async ({ attemptId }) =>
			handleEnvelope(() =>
				readJournal("attempt", [attemptId], new Map(), options.dbUrl),
			),
	);

	server.registerTool(
		"aqven_attempt_content",
		{
			description:
				"Read one attempt body as a bounded byte range (base64 or utf8, with optional jsonPath extraction) and sha256 descriptor.",
			inputSchema: attemptContentSchema,
			annotations: READ_ONLY,
		},
		async ({ attemptId, field, offset, limit, encoding, jsonPath }) =>
			handleEnvelope(() =>
				readAttemptContent({
					dbUrl: options.dbUrl,
					attemptId,
					field,
					offset,
					limit,
					encoding,
					jsonPath,
				}),
			),
	);

	server.registerTool(
		"aqven_artifact_get",
		{
			description:
				"Get an artifact descriptor; supplying limit also returns a bounded byte range (base64 or utf8, with optional jsonPath extraction).",
			inputSchema: artifactSchema,
			annotations: READ_ONLY,
		},
		async ({ runId, name, offset, limit, encoding, jsonPath }) =>
			handleEnvelope(() =>
				readArtifactContent({
					dbUrl: options.dbUrl,
					runId,
					name,
					offset,
					limit,
					encoding,
					jsonPath,
				}),
			),
	);

	server.registerTool(
		"aqven_matrices_list",
		{
			description: "List matrix summaries and stored-report metadata.",
			inputSchema: z
				.object({
					probe: boundedText.optional(),
					limit: listLimit,
					offset: chunkOffset,
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({ probe, limit, offset }) =>
			handleEnvelope(async () => {
				const flags = new Map<string, string>([
					["--limit", String(limit)],
					...(offset > 0 ? ([["--offset", String(offset)]] as const) : []),
				]);
				setFlag(flags, "--probe", probe);
				return readJournal("matrices", [], flags, options.dbUrl);
			}),
	);

	server.registerTool(
		"aqven_matrix_get",
		{
			description:
				"Get a matrix by id/prefix with multi-dimensional eval & metrics slices ('summary', 'metrics', 'flaky', 'intraRunSplits', plus 'runs', 'infra', 'report', 'items'). Reads persisted reports only.",
			inputSchema: z
				.object({
					matrixId: boundedText,
					selectors: matrixSelectors,
					limit: detailLimit,
					offset: chunkOffset,
					match: boundedText.optional(),
					minPresent: z.number().int().min(0).optional(),
					maxPresent: z.number().int().min(0).optional(),
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({
			matrixId,
			selectors,
			limit,
			offset,
			match,
			minPresent,
			maxPresent,
		}) =>
			handleEnvelope(async () => {
				const legacySet = new Set(["runs", "infra", "report", "items"]);
				const legacySelectors = selectors.filter((s) => legacySet.has(s));
				const analyticsSelectors = selectors.filter((s) => !legacySet.has(s));

				const flags = new Map<string, string>([
					["--limit", String(limit)],
					...(offset > 0 ? ([["--offset", String(offset)]] as const) : []),
				]);
				for (const selector of legacySelectors) {
					flags.set(`--${selector}`, "true");
				}
				const base = await readJournal<JsonEnvelope<Record<string, unknown>>>(
					"matrix",
					[matrixId],
					flags,
					options.dbUrl,
				);
				if (analyticsSelectors.length > 0) {
					const extra = await readMatrixSlices({
						dbUrl: options.dbUrl,
						probesDir: options.probesDir,
						matrixId,
						selectors: analyticsSelectors,
						limit,
						offset,
						match,
						minPresent,
						maxPresent,
					});
					base.data = { ...base.data, ...extra };
				}
				return base;
			}),
	);

	server.registerTool(
		"aqven_matrix_compare",
		{
			description:
				"Side-by-side comparison of two stability/variant matrices across repeatability (pass@1, pass^m, gap, intraRunSplits), Golden coverage, partition ARI/F1, infra cost/latency/retries, check pass rates, and all probe metrics (pooled ratios & cross-rep means with polarity and improved indicators).",
			inputSchema: matrixCompareSchema,
			annotations: READ_ONLY,
		},
		async ({ matrixA, matrixB }) =>
			handleEnvelope(() =>
				readMatrixCompare({
					dbUrl: options.dbUrl,
					probesDir: options.probesDir,
					matrixA,
					matrixB,
				}),
			),
	);

	server.registerTool(
		"aqven_matrix_content",
		{
			description:
				"Read bounded byte ranges (base64 or utf8, with optional jsonPath extraction) of a stored matrix stability report or sub-part.",
			inputSchema: matrixContentSchema,
			annotations: READ_ONLY,
		},
		async ({ matrixId, part, byteOffset, maxBytes, encoding, jsonPath }) =>
			handleEnvelope(() =>
				readMatrixContent({
					dbUrl: options.dbUrl,
					matrixId,
					part,
					byteOffset,
					maxBytes,
					encoding,
					jsonPath,
				}),
			),
	);

	server.registerTool(
		"aqven_step_get",
		{
			description:
				"Get step inspection by stepRowId/prefix or semantic selector (<runId>:<stepId>[#<N>]), including hierarchy, attempts (providerObserved, error.code), retryTrace, fallbackEvents, and bounded body previews.",
			inputSchema: stepGetSchema,
			annotations: READ_ONLY,
		},
		async ({ step, runId, includeAttempts, previewBytes }) =>
			handleEnvelope(() =>
				readStepInspection({
					dbUrl: options.dbUrl,
					cwd: options.cwd,
					step,
					runId,
					includeAttempts,
					previewBytes,
				}),
			),
	);

	server.registerTool(
		"aqven_step_content",
		{
			description:
				"Read full or sliced step input, output, or linked attempt payloads as a bounded byte range (base64 or utf8, with optional jsonPath extraction) and sha256 descriptor.",
			inputSchema: stepContentSchema,
			annotations: READ_ONLY,
		},
		async ({ runId, step, part, offset, limit, encoding, jsonPath }) =>
			handleEnvelope(() =>
				readStepContent({
					dbUrl: options.dbUrl,
					cwd: options.cwd,
					runId,
					step,
					part,
					offset,
					limit,
					encoding,
					jsonPath,
				}),
			),
	);

	server.registerTool(
		"aqven_step_query",
		{
			description:
				"Query, filter, and project structured JSON step inputs/outputs across all steps of a single run OR across a named step in every run of a matrix — replaces ad-hoc inspection scripts.",
			inputSchema: stepQuerySchema,
			annotations: READ_ONLY,
		},
		async ({
			runId,
			matrixId,
			stepId,
			part,
			jsonPath,
			match,
			fields,
			limit,
			offset,
		}) =>
			handleEnvelope(() =>
				readStepQuery({
					dbUrl: options.dbUrl,
					cwd: options.cwd,
					runId,
					matrixId,
					stepId,
					part,
					jsonPath,
					match,
					fields,
					limit,
					offset,
				}),
			),
	);

	server.registerTool(
		"aqven_history",
		{
			description:
				"List a probe's iteration history with metrics, check counts, persisted Golden totals, cost/duration, and recorded notes.",
			inputSchema: historySchema,
			annotations: READ_ONLY,
		},
		async ({ probeId, limit, offset }) =>
			handleEnvelope(() =>
				readProbeHistory({
					dbUrl: options.dbUrl,
					probesDir: options.probesDir,
					probeId,
					limit,
					offset,
				}),
			),
	);

	server.registerTool(
		"aqven_note_add",
		{
			description:
				"Append an experiment note (learning, falsifiable hypothesis, and single next variable) to a run in the journal.",
			inputSchema: noteAddSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ runId, text, kind }) =>
			handleEnvelope(() =>
				writeRunNote({
					dbUrl: options.dbUrl,
					runId,
					text,
					kind,
				}),
			),
	);

	server.registerTool(
		"aqven_run_trace",
		{
			description:
				"Get hierarchical execution trace for a run (step tree via parentStepRowId/parentStepId/iteration, durations, costs, attempts with providerObserved and error.code, retryTrace, and llm_fallback events).",
			inputSchema: runTraceSchema,
			annotations: READ_ONLY,
		},
		async ({ runId, includeAttempts, limit, offset }) =>
			handleEnvelope(() =>
				readRunTrace({
					dbUrl: options.dbUrl,
					runId,
					includeAttempts,
					limit,
					offset,
				}),
			),
	);

	server.registerTool(
		"aqven_probe_validate",
		{
			description:
				"Validate a probe definition by probeId using validateProbeDefinition with loaded project AqvenConfig, returning structured validation status, issues, warnings, and notes.",
			inputSchema: probeValidateSchema,
			annotations: READ_ONLY,
		},
		async ({ probeId, checkGoldenSet }) =>
			handleEnvelope(() =>
				readProbeValidation({
					dbUrl: options.dbUrl,
					probesDir: options.probesDir,
					probeId,
					checkGoldenSet,
				}),
			),
	);

	server.registerTool(
		"aqven_pipelines_list",
		{
			description:
				"List discovered multi-probe Pipelines, their stage DAG topology, execution policies (mode, onCheckFail), and latest campaign run.",
			inputSchema: z.object({}).strict(),
			annotations: READ_ONLY,
		},
		async () =>
			handleEnvelope(async () => {
				const probesDir = options.probesDir ?? process.env.PROBE_DIR;
				const pipelinesDir = resolvePipelinesDir(probesDir);
				const { result: discoveredPipelines } = await withHotImportScope(
					(importer) =>
						discoverPipelines(pipelinesDir, probesDir, { importer }),
				);
				const client = await createPlatformReadDb(options.dbUrl);
				try {
					const summaries = await pipelineSummariesOf({
						client,
						probes: new Map(),
						probeErrors: [],
						pipelines: discoveredPipelines.pipelines,
						pipelineErrors: discoveredPipelines.errors,
						config: undefined,
						probeDir: probesDir ?? "probes",
						dbUrl: options.dbUrl ?? "file:./.aqven/platform.db",
					});
					return envelope({
						pipelines: summaries,
						errors: discoveredPipelines.errors,
					});
				} finally {
					client.close();
				}
			}),
	);

	server.registerTool(
		"aqven_pipeline_get",
		{
			description:
				"Read a Pipeline definition, its connected probe Stage DAG graph, and recent pipeline campaign runs.",
			inputSchema: z
				.object({
					pipelineId: boundedText,
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({ pipelineId }) =>
			handleEnvelope(async () => {
				const probesDir = options.probesDir ?? process.env.PROBE_DIR;
				const pipelinesDir = resolvePipelinesDir(probesDir);
				const { result: discoveredPipelines } = await withHotImportScope(
					(importer) =>
						discoverPipelines(pipelinesDir, probesDir, { importer }),
				);
				const client = await createPlatformReadDb(options.dbUrl);
				try {
					const detail = await pipelineDetailOf(
						{
							client,
							probes: new Map(),
							probeErrors: [],
							pipelines: discoveredPipelines.pipelines,
							pipelineErrors: discoveredPipelines.errors,
							config: undefined,
							probeDir: probesDir ?? "probes",
							dbUrl: options.dbUrl ?? "file:./.aqven/platform.db",
						},
						pipelineId,
					);
					if (!detail) {
						throw new JournalCliError(
							"not_found",
							`Pipeline "${pipelineId}" not found`,
						);
					}
					return envelope(detail);
				} finally {
					client.close();
				}
			}),
	);

	server.registerTool(
		"aqven_pipeline_run_get",
		{
			description:
				"Inspect a Pipeline campaign run: per-stage item funnel, per-stage probe.evaluate metrics (min, p50, mean, max), stage check pass rates, HITL suspended groups by (stageId, reasonCode) with available actions, and paginated item runs.",
			inputSchema: z
				.object({
					pipelineRunId: boundedText,
					status: z.enum(RUN_STATUSES).optional(),
					limit: detailLimit,
					offset: chunkOffset,
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({ pipelineRunId, status, limit, offset }) =>
			handleEnvelope(async () => {
				const probesDir = options.probesDir ?? process.env.PROBE_DIR;
				const pipelinesDir = resolvePipelinesDir(probesDir);
				const {
					result: [discoveredPipelines, discoveredProbes],
				} = await withHotImportScope((importer) =>
					Promise.all([
						discoverPipelines(pipelinesDir, probesDir, { importer }),
						probesDir
							? discoverProbes(probesDir, { importer })
							: Promise.resolve({ probes: new Map(), errors: [] }),
					]),
				);
				const client = await createPlatformReadDb(options.dbUrl);
				try {
					const detail = await pipelineRunDetailOf(
						{
							client,
							probes: discoveredProbes.probes,
							probeErrors: discoveredProbes.errors,
							pipelines: discoveredPipelines.pipelines,
							pipelineErrors: discoveredPipelines.errors,
							config: undefined,
							probeDir: probesDir ?? "probes",
							dbUrl: options.dbUrl ?? "file:./.aqven/platform.db",
							cwd: options.cwd,
						},
						pipelineRunId,
					);
					if (!detail) {
						throw new JournalCliError(
							"not_found",
							`Pipeline run "${pipelineRunId}" not found`,
						);
					}
					const filteredItems = status
						? detail.items.filter((i) => i.status === status)
						: detail.items;
					const pagedItems = filteredItems.slice(offset, offset + limit);
					return envelope(
						{
							...detail,
							items: pagedItems,
						},
						{
							limit,
							...(offset > 0 ? { offset } : {}),
							returned: pagedItems.length,
							hasMore: offset + pagedItems.length < filteredItems.length,
						},
					);
				} finally {
					client.close();
				}
			}),
	);

	server.registerTool(
		"aqven_pipeline_validate",
		{
			description:
				"Run $0 static validation on a Pipeline definition (stage DAG uniqueness, probe workflow contracts, execution mode and onCheckFail policies, plus optional batchReadiness pre-flight).",
			inputSchema: z
				.object({
					pipelineId: boundedText,
					checkBatch: z.boolean().optional(),
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({ pipelineId, checkBatch }) =>
			handleEnvelope(async () => {
				const probesDir = options.probesDir ?? process.env.PROBE_DIR;
				const pipelinesDir = resolvePipelinesDir(probesDir);
				const {
					result: { discovered, config, discoveredProbes },
				} = await withHotImportScope(async (importer) => {
					const disc = await discoverPipelines(pipelinesDir, probesDir, {
						importer,
					});
					if (!checkBatch) {
						return {
							discovered: disc,
							config: undefined,
							discoveredProbes: { probes: new Map(), errors: [] },
						};
					}
					const [cfg, discProbes] = await Promise.all([
						loadAqvenConfig(probesDir, { importer }),
						probesDir
							? discoverProbes(probesDir, { importer })
							: Promise.resolve({ probes: new Map(), errors: [] }),
					]);
					return {
						discovered: disc,
						config: cfg,
						discoveredProbes: discProbes,
					};
				});
				const loaded = discovered.pipelines.get(pipelineId);
				if (!loaded) {
					throw new JournalCliError(
						"not_found",
						`Pipeline "${pipelineId}" not found`,
					);
				}
				const validation = validatePipelineDefinition(loaded.definition);
				if (!checkBatch) {
					return envelope(validation);
				}
				const batchReadiness = await evaluatePipelineBatchReadiness(
					loaded.definition,
					{
						config,
						probes: discoveredProbes.probes,
						pipelines: discovered.pipelines,
						probesDir,
					},
				);
				return envelope({
					...validation,
					batchReadiness,
				});
			}),
	);

	server.registerTool(
		"aqven_pipeline_results",
		{
			description:
				"Read final completed item results of a Pipeline Run: omit itemKey to list completed item keys, byte sizes, and optional jsonPath projections; pass itemKey to read that item's final result JSON (with optional jsonPath extraction and UTF-8/base64 byte-range pagination).",
			inputSchema: z
				.object({
					pipelineRunId: boundedText,
					itemKey: boundedText.optional(),
					status: z.enum(RUN_STATUSES).optional(),
					match: boundedText.optional(),
					jsonPath: boundedText.optional(),
					limit: detailLimit.optional(),
					offset: chunkOffset.optional(),
					chunkOffset: chunkOffset.optional(),
					chunkLimit: chunkLimit.optional(),
					encoding: z.enum(["utf8", "base64"]).optional(),
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({
			pipelineRunId,
			itemKey,
			status,
			match,
			jsonPath,
			limit,
			offset,
			chunkOffset: cOffset,
			chunkLimit: cLimit,
			encoding,
		}) =>
			handleEnvelope(async () => {
				const client = await createPlatformReadDb(options.dbUrl);
				try {
					const res = await readPipelineRunResults({
						client,
						pipelineRunId,
						itemKey,
						status,
						match,
						jsonPath,
						limit,
						offset,
						chunkOffset: cOffset,
						chunkLimit: cLimit,
						encoding,
					});
					return envelope(res.data, res.page);
				} finally {
					client.close();
				}
			}),
	);

	server.registerTool(
		"aqven_pipeline_export",
		{
			description:
				"Export all completed item results of a Pipeline Run to a local directory as per-item JSON files (items/<itemKey>.json) + manifest.json, with optional local media asset bundling (includeMedia=true -> media/<itemKey>/...). Returns a compact export summary.",
			inputSchema: z
				.object({
					pipelineRunId: boundedText,
					outputDir: z.string().min(1).max(2048),
					includeMedia: z.boolean().optional(),
					itemKeys: z.array(boundedText).max(5000).optional(),
					compact: z.boolean().optional(),
					overwrite: z.boolean().optional(),
				})
				.strict(),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({
			pipelineRunId,
			outputDir,
			includeMedia,
			itemKeys,
			compact,
			overwrite,
		}) =>
			handleEnvelope(async () => {
				const probesDir = options.probesDir ?? process.env.PROBE_DIR;
				const pipelinesDir = resolvePipelinesDir(probesDir);
				const { result: discovered } = await withHotImportScope((importer) =>
					discoverPipelines(pipelinesDir, probesDir, { importer }),
				);
				const client = await createPlatformReadDb(options.dbUrl);
				try {
					const headerRes = await client.execute({
						sql: `SELECT pipeline_id FROM pipeline_runs
						      WHERE pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?
						      ORDER BY started_at DESC LIMIT 2`,
						args: [pipelineRunId, pipelineRunId.length, pipelineRunId],
					});
					const matchedPipelineId =
						headerRes.rows.length === 1
							? String(headerRes.rows[0]?.pipeline_id ?? "")
							: "";
					const loaded = matchedPipelineId
						? discovered.pipelines.get(matchedPipelineId)
						: undefined;
					const summary = await exportPipelineRunToDirectory({
						client,
						pipelineRunId,
						outputDir,
						pipeline: loaded?.definition,
						includeMedia,
						itemKeys,
						compact,
						overwrite,
						cwd: options.cwd,
						dbUrl: options.dbUrl,
						probesDir,
					});
					return envelope(summary);
				} finally {
					client.close();
				}
			}),
	);

	server.registerTool(
		"aqven_batches_list",
		{
			description:
				"List durable provider batch jobs across pipeline runs with status, wave, request progress, media counts, and cost telemetry.",
			inputSchema: z
				.object({
					pipelineRunId: boundedText.optional(),
					status: z.enum(BATCH_JOB_STATUSES).optional(),
					activeOnly: z.boolean().optional(),
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({ pipelineRunId, status, activeOnly }) =>
			handleEnvelope(async () => {
				const client = await createPlatformReadDb(options.dbUrl);
				try {
					const batches = await listBatchJobsOf(client, {
						pipelineRunId,
						status,
						activeOnly,
					});
					return envelope({
						batches,
						total: batches.length,
					});
				} finally {
					client.close();
				}
			}),
	);

	server.registerTool(
		"aqven_batch_sync",
		{
			description:
				"Poll remote provider batch jobs, ingest completed or failed batch results into the journal, and optionally resume waiting_batch pipeline runs.",
			inputSchema: z
				.object({
					pipelineRunId: boundedText.optional(),
					batchJobId: boundedText.optional(),
					resumeWaitingPipelines: z.boolean().optional(),
				})
				.strict(),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
		},
		async ({ pipelineRunId, batchJobId, resumeWaitingPipelines }) =>
			handleEnvelope(async () => {
				const probesDir = options.probesDir ?? process.env.PROBE_DIR;
				const pipelinesDir = resolvePipelinesDir(probesDir);
				const {
					result: [config, discoveredPipelines, discoveredProbes],
				} = await withHotImportScope((importer) =>
					Promise.all([
						loadAqvenConfig(probesDir, { importer }),
						discoverPipelines(pipelinesDir, probesDir, { importer }),
						probesDir
							? discoverProbes(probesDir, { importer })
							: Promise.resolve({ probes: new Map(), errors: [] }),
					]),
				);
				const effectiveDbUrl = options.dbUrl ?? "file:./.aqven/platform.db";
				const client = await createPlatformReadDb(options.dbUrl);
				const apiCtx: ApiContext = {
					client,
					probes: discoveredProbes.probes,
					probeErrors: discoveredProbes.errors,
					pipelines: discoveredPipelines.pipelines,
					pipelineErrors: discoveredPipelines.errors,
					pipelineDir: pipelinesDir,
					config,
					probeDir: probesDir ?? "probes",
					dbUrl: effectiveDbUrl,
					cwd: options.cwd,
					controllerEnabled:
						!effectiveDbUrl.includes("mode=ro") &&
						!effectiveDbUrl.includes(":memory:"),
				};
				try {
					const synced = await syncBatchesViaApi(apiCtx, {
						pipelineRunId,
						batchJobId,
						resumeWaitingPipelines: resumeWaitingPipelines ?? true,
					});
					return envelope(synced);
				} finally {
					closeApiContext(apiCtx);
				}
			}),
	);

	if (options.enableFinalize) {
		server.registerTool(
			"aqven_run_finalize_orphaned",
			{
				description:
					"Finalize a confirmed orphaned run. Default is read-only dry-run; apply requires an interactive human approval and writes an audit event.",
				inputSchema: z
					.object({
						runId: boundedText,
						orphaned: z.literal(true),
						reason: z.string().min(1).max(4000),
						apply: z.boolean().default(false),
					})
					.strict(),
				annotations: {
					readOnlyHint: false,
					destructiveHint: true,
					idempotentHint: false,
					openWorldHint: false,
				},
			},
			async ({ runId, orphaned, reason, apply }, ctx) => {
				try {
					const plan = await readJournal<JsonEnvelope<FinalizeDto>>(
						"finalize",
						["finalize", runId],
						new Map([
							["--orphaned", String(orphaned)],
							["--reason", reason],
						]),
						options.dbUrl,
					);
					if (!apply) return envelopeResult(plan);
					const planHash = finalizePlanHash(plan.data, reason);
					const approvalState =
						ctx.mcpReq.requestState<FinalizeApprovalState>();
					const approvalResponse = inputResponse(
						ctx.mcpReq.inputResponses,
						"finalize_orphaned",
					);
					const approvalMatchesPlan =
						approvalState?.runId === plan.data.runId &&
						approvalState.reason === reason &&
						approvalState.planHash === planHash;
					if (!approvalMatchesPlan || approvalResponse.kind === "missing") {
						if (!approvalStateCodec) {
							throw new McpProtocolError(
								"Finalize approval codec is unavailable",
							);
						}
						const reasonPreview =
							reason.length > 500 ? `${reason.slice(0, 500)}…` : reason;
						return inputRequired({
							inputRequests: {
								finalize_orphaned: inputRequired.elicit({
									message: `Finalize orphaned run ${plan.data.runId} as error? Previous status: ${plan.data.previousStatus}; attempts=${plan.data.wouldUpdate.attemptIds.length}; steps=${plan.data.wouldUpdate.stepIds.length}. Reason: ${JSON.stringify(reasonPreview)}. This closes running attempts/steps and writes an audit event.`,
									requestedSchema: finalizeApprovalSchema,
								}),
							},
							requestState: await approvalStateCodec.mint({
								runId: plan.data.runId,
								reason,
								planHash,
							}),
						});
					}
					const approval = acceptedContent(
						ctx.mcpReq.inputResponses,
						"finalize_orphaned",
						finalizeApprovalSchema,
					);
					if (
						approvalResponse.kind !== "elicit" ||
						approvalResponse.action !== "accept" ||
						approval?.confirm !== true
					) {
						throw new McpToolError(
							"approval_declined",
							"Human approval was not granted; no journal changes were made.",
						);
					}
					const applied = await readJournal<JsonEnvelope<FinalizeDto>>(
						"finalize",
						["finalize", plan.data.runId],
						new Map([
							["--orphaned", "true"],
							["--reason", reason],
							["--yes", "true"],
						]),
						options.dbUrl,
					);
					return envelopeResult(applied);
				} catch (error) {
					return errorResult(error);
				}
			},
		);
	}

	return server;
}

function finalizePlanHash(plan: FinalizeDto, reason: string): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				runId: plan.runId,
				reason,
				previousStatus: plan.previousStatus,
				wouldUpdate: plan.wouldUpdate,
			}),
		)
		.digest("hex");
}

async function readJournal<T = unknown>(
	command: JournalCommand,
	positionals: string[],
	flags: Map<string, string>,
	dbUrl: string | undefined,
	selection: Pick<JournalCommandArgs, "matrixId" | "matrixOnly"> = {},
): Promise<T> {
	const output: string[] = [];
	const errors: string[] = [];
	flags.set("--json", "true");
	const code = await executeJournalCommand(
		command,
		{ positionals, flags, ...selection },
		{
			dbUrl,
			log: (line) => output.push(line),
			error: (line) => errors.push(line),
		},
	);
	if (code !== 0 || output.length !== 1 || errors.length > 0) {
		throw new McpProtocolError(
			`Journal command ${command} failed: ${errors.join("; ") || `exit ${code}`}`,
		);
	}
	return compactMalformedBodies(JSON.parse(output[0] as string)) as T;
}

function compactMalformedBodies(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(compactMalformedBodies);
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if (
		record.jsonValid === false &&
		typeof record.raw === "string" &&
		Object.keys(record).length === 2
	) {
		const bytes = Buffer.from(record.raw, "utf8");
		return {
			jsonValid: false,
			absent: false,
			bytes: bytes.length,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
	}
	return Object.fromEntries(
		Object.entries(record).map(([key, entry]) => [
			key,
			compactMalformedBodies(entry),
		]),
	);
}

async function handleEnvelope(
	read: () => Promise<unknown>,
): Promise<CallToolResult> {
	try {
		return envelopeResult(await read());
	} catch (error) {
		return errorResult(error);
	}
}

function envelopeResult(envelope: unknown): CallToolResult {
	const text = JSON.stringify(envelope);
	const bytes = Buffer.byteLength(text);
	if (bytes > MAX_SUMMARY_RESPONSE_BYTES) {
		throw new McpToolError(
			"response_too_large",
			`Response is ${bytes} bytes; the MCP summary limit is ${MAX_SUMMARY_RESPONSE_BYTES}. Use fewer selectors, a smaller limit, or ranged content reads.`,
		);
	}
	return {
		content: [{ type: "text", text }],
	};
}

function errorResult(error: unknown): CallToolResult {
	const known =
		error instanceof JournalCliError ||
		error instanceof McpToolError ||
		error instanceof AqvenError;
	const candidates =
		error instanceof JournalCliError
			? error.candidates
			: error instanceof AmbiguousEntityIdError
				? [...error.candidates]
				: undefined;
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: JSON.stringify({
					schemaVersion: 1,
					error: {
						code: known ? error.code : "internal_error",
						message: known ? error.message : "Internal journal tool failure",
						...(candidates ? { candidates } : {}),
					},
				}),
			},
		],
	};
}

function setFlag(
	flags: Map<string, string>,
	name: string,
	value: string | undefined,
): void {
	if (value !== undefined) flags.set(name, value);
}
