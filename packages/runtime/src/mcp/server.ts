import { createHash, randomBytes } from "node:crypto";
import { ATTEMPT_STATUSES, RUN_KINDS, RUN_STATUSES } from "@aqven/db";
import {
	type CallToolResult,
	McpServer,
	acceptedContent,
	createRequestStateCodec,
	inputRequired,
	inputResponse,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { executeJournalCommand } from "../journal-read";
import type { JournalCommand, JournalCommandArgs } from "../journal-read";
import type { FinalizeDto, JsonEnvelope } from "../journal-read/dto";
import { JournalCliError } from "../journal-read/errors";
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

class McpToolError extends Error {
	constructor(
		readonly code: "response_too_large" | "approval_declined",
		message: string,
	) {
		super(message);
	}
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
		]),
	)
	.max(7)
	.default([]);

const matrixSelectors = z
	.array(z.enum(["runs", "infra", "report", "items"]))
	.max(4)
	.default([]);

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
	})
	.strict();

const finalizeApprovalSchema = z.object({ confirm: z.boolean() });

const artifactSchema = z
	.object({
		runId: boundedText,
		name: boundedText,
		offset: chunkOffset,
		limit: z.number().int().min(1).max(CHUNK_LIMIT).optional(),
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
				"Get a run by id/prefix. Selectors add compact collections; bodies stay as descriptors. Use artifact/attempt content tools for bytes.",
			inputSchema: z
				.object({
					runId: boundedText,
					selectors: runSelectors,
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
				for (const selector of selectors) {
					flags.set(`--${selector}`, "true");
				}
				setFlag(flags, "--attempt-status", attemptStatuses?.join(","));
				setFlag(flags, "--item", item);
				setFlag(flags, "--stage", stage);
				setFlag(flags, "--event-type", eventTypes?.join(","));
				return readJournal("run", [runId], flags, options.dbUrl);
			}),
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
				"Read one attempt body as a bounded base64 byte range with a sha256 descriptor.",
			inputSchema: attemptContentSchema,
			annotations: READ_ONLY,
		},
		async ({ attemptId, field, offset, limit }) =>
			handleEnvelope(() =>
				readAttemptContent({
					dbUrl: options.dbUrl,
					attemptId,
					field,
					offset,
					limit,
				}),
			),
	);

	server.registerTool(
		"aqven_artifact_get",
		{
			description:
				"Get an artifact descriptor; supplying limit also returns a bounded base64 byte range.",
			inputSchema: artifactSchema,
			annotations: READ_ONLY,
		},
		async ({ runId, name, offset, limit }) =>
			handleEnvelope(() =>
				readArtifactContent({
					dbUrl: options.dbUrl,
					runId,
					name,
					offset,
					limit,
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
				"Get a matrix by id/prefix. Report selectors read only the stored report; they never recompute it.",
			inputSchema: z
				.object({
					matrixId: boundedText,
					selectors: matrixSelectors,
					limit: detailLimit,
					offset: chunkOffset,
				})
				.strict(),
			annotations: READ_ONLY,
		},
		async ({ matrixId, selectors, limit, offset }) =>
			handleEnvelope(async () => {
				const flags = new Map<string, string>([
					["--limit", String(limit)],
					...(offset > 0 ? ([["--offset", String(offset)]] as const) : []),
				]);
				for (const selector of selectors) {
					flags.set(`--${selector}`, "true");
				}
				return readJournal("matrix", [matrixId], flags, options.dbUrl);
			}),
	);

	server.registerTool(
		"aqven_matrix_content",
		{
			description:
				"Read bounded base64 byte ranges of a stored matrix stability report (full JSON or report/goldenReport/items/betweenValues slice) with sha256 descriptor.",
			inputSchema: matrixContentSchema,
			annotations: READ_ONLY,
		},
		async ({ matrixId, part, byteOffset, maxBytes }) =>
			handleEnvelope(() =>
				readMatrixContent({
					dbUrl: options.dbUrl,
					matrixId,
					part,
					byteOffset,
					maxBytes,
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
				"Read full or sliced step input, output, or linked attempt payloads (prompts, modelMessages, raw/parsed) as a bounded base64 byte range with sha256 descriptor.",
			inputSchema: stepContentSchema,
			annotations: READ_ONLY,
		},
		async ({ runId, step, part, offset, limit }) =>
			handleEnvelope(() =>
				readStepContent({
					dbUrl: options.dbUrl,
					cwd: options.cwd,
					runId,
					step,
					part,
					offset,
					limit,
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
							throw new Error("Finalize approval codec is unavailable");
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
		throw new Error(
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
		error instanceof JournalCliError || error instanceof McpToolError;
	const candidates =
		error instanceof JournalCliError ? error.candidates : undefined;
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
