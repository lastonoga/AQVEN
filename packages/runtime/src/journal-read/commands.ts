import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
	ATTEMPT_STATUSES,
	DEFINITION_KINDS,
	RUN_KINDS,
	RUN_STATUSES,
	VERDICTS,
	createPlatformJournalWriteDb,
	createPlatformReadDb,
} from "@aqven/db";
import type { StepRetryTraceEntry } from "@aqven/shared";
import type { Client } from "@libsql/client";
import { loadAqvenConfig, projectEmbedderOf } from "../config";
import { readStabilityReport, recomputeRunEvaluation } from "../lifecycle";
import type { PartitionReport } from "../partition";
import { discoverProbes } from "../registry";
import {
	type RunGoldenComparisonDto,
	deriveRunGoldenComparison,
	readRunGoldenReport,
} from "../run-golden";
import {
	type DefinitionRecord,
	getDefinition,
	listDefinitions,
} from "./definitions";
import { diffDefinitionContent } from "./diff";
import {
	type AttemptDetailDto,
	type CollectionDto,
	type DefinitionDetailDto,
	type DefinitionDiffDto,
	type DefinitionDto,
	type FinalizeDto,
	type GoldenSetDetailDto,
	type MatrixDetailDto,
	type OutDto,
	type PageDto,
	type RunDetailDto,
	type RunTraceDto,
	type RunTraceStepNodeDto,
	type StepAttemptDto,
	type StepDetailDto,
	type StepFallbackEventDto,
	bodyBytes,
	bodyValue,
	envelope,
} from "./dto";
import { JournalCliError, invalidArgument } from "./errors";
import {
	listGoldenItems,
	listGoldenSets,
	listVerdicts,
	resolveGoldenSet,
} from "./golden";
import {
	getDbInfo,
	getRunTrace,
	getStep,
	getStepAttempts,
	readFullStepBody,
} from "./inspection";
import {
	getArtifact,
	getAttempt,
	getAttemptBodies,
	getMatrixSummary,
	getRun,
	getRunInput,
	getStoredStabilityReport,
	listArtifacts,
	listAttempts,
	listChecks,
	listEvents,
	listMatrices,
	listMetrics,
	listNotes,
	listRuns,
	listSteps,
} from "./model";
import { resolveJournalId } from "./prefix";

export type JournalCommand =
	| "runs"
	| "run"
	| "attempt"
	| "artifact"
	| "matrices"
	| "matrix"
	| "golden-list"
	| "golden-show"
	| "golden-verdicts"
	| "definitions"
	| "definition"
	| "definition-diff"
	| "step"
	| "db-info"
	| "finalize";

export interface JournalCommandArgs {
	positionals: string[];
	flags: Map<string, string>;
	/** Typed adapter values; unlike flags, these preserve literal "true" ids. */
	matrixId?: string;
	matrixOnly?: boolean;
}

export interface JournalCommandOptions {
	dbUrl?: string;
	cwd?: string;
	log?: (line: string) => void;
	error?: (line: string) => void;
}

interface Io {
	log: (line: string) => void;
	error: (line: string) => void;
}

const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_DETAIL_LIMIT = 100;
const MAX_LIMIT = 1000;

export const PROBE_DIR_CANDIDATES = [
	"probes",
	"packages/boilerplate/template/probes",
	"src/probes",
	"example/probes",
] as const;

export function resolveProbesDir(
	explicit?: string,
	cwd: string = process.cwd(),
): string {
	const envOrExplicit = explicit ?? process.env.PROBE_DIR;
	if (envOrExplicit) {
		const dir = path.resolve(cwd, envOrExplicit);
		if (!existsSync(dir)) {
			throw new JournalCliError(
				"not_found",
				`PROBE_DIR "${dir}" does not exist. Set PROBE_DIR to a readable probes directory.`,
			);
		}
		return dir;
	}
	for (const candidate of PROBE_DIR_CANDIDATES) {
		const dir = path.resolve(cwd, candidate);
		if (existsSync(dir)) return dir;
	}
	throw new JournalCliError(
		"not_found",
		`No probe directory found (tried: ${PROBE_DIR_CANDIDATES.join(", ")}). Set PROBE_DIR explicitly.`,
	);
}

export async function executeJournalCommand(
	command: JournalCommand,
	parsed: JournalCommandArgs,
	options: JournalCommandOptions = {},
): Promise<number> {
	const io: Io = {
		log: options.log ?? console.log,
		error: options.error ?? console.error,
	};
	switch (command) {
		case "runs":
			return runsCommand(parsed, options.dbUrl, io);
		case "run":
			return runReadCommand(parsed, options.dbUrl, io, options.cwd);
		case "attempt":
			return attemptCommand(parsed, options.dbUrl, io);
		case "artifact":
			return artifactCommand(parsed, options.dbUrl, io);
		case "matrices":
			return matricesCommand(parsed, options.dbUrl, io);
		case "matrix":
			return matrixCommand(parsed, options.dbUrl, io, options.cwd);
		case "golden-list":
			return goldenListCommand(parsed, options.dbUrl, io);
		case "golden-show":
			return goldenShowCommand(parsed, options.dbUrl, io);
		case "golden-verdicts":
			return goldenVerdictsCommand(parsed, options.dbUrl, io);
		case "definitions":
			return definitionsCommand(parsed, options.dbUrl, io);
		case "definition":
			return definitionCommand(parsed, options.dbUrl, io);
		case "definition-diff":
			return definitionDiffCommand(parsed, options.dbUrl, io);
		case "step":
			return stepCommand(parsed, options.dbUrl, io, options.cwd);
		case "db-info":
			return dbInfoCommand(parsed, options.dbUrl, io);
		case "finalize":
			return finalizeCommand(parsed, options.dbUrl, io);
	}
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

async function runsCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const limit = readLimit(parsed, DEFAULT_LIST_LIMIT);
	const offset = readOffset(parsed);
	await withReadDb(dbUrl, async (client) => {
		const matrixFlag = optionalValue(parsed, "--matrix");
		if (parsed.matrixId !== undefined && matrixFlag !== undefined) {
			throw invalidArgument("typed matrixId cannot be combined with --matrix");
		}
		if (parsed.matrixId !== undefined && parsed.matrixOnly) {
			throw invalidArgument("matrixId and matrixOnly are mutually exclusive");
		}
		const matrixOnly =
			parsed.matrixOnly ??
			(parsed.matrixId === undefined && matrixFlag === "true");
		const matrix =
			parsed.matrixId ??
			(matrixFlag === undefined || matrixOnly
				? undefined
				: await resolveJournalId(client, "matrix", matrixFlag));
		const result = await listRuns(
			client,
			{
				probe: optionalValue(parsed, "--probe"),
				matrix,
				matrixOnly,
				statuses: enumFilter(parsed, "--status", RUN_STATUSES),
				kind: singleEnumFilter(parsed, "--kind", RUN_KINDS),
				dataset: optionalValue(parsed, "--dataset"),
				hash: optionalValue(parsed, "--hash"),
				since: sinceFilter(parsed),
			},
			limit,
			offset,
		);
		if (isJson(parsed)) {
			io.log(JSON.stringify(envelope(result.items, result.page), null, 2));
			return;
		}
		for (const run of result.items) {
			io.log(
				[
					run.startedAt,
					run.runId,
					run.probeId,
					run.kind,
					run.status,
					run.matrixId ?? "",
					run.modelRequested ?? "",
				].join("  "),
			);
		}
		if (result.page.hasMore) io.log(`… more runs (limit ${limit})`);
	});
	return 0;
}

async function runReadCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
	cwd?: string,
): Promise<number> {
	const id = parsed.positionals[0];
	if (!id) throw invalidArgument("run <id> requires a run id or unique prefix");
	const recompute = parsed.flags.has("--recompute");
	const includeGolden = parsed.flags.has("--golden");
	const limit = readLimit(parsed, DEFAULT_DETAIL_LIMIT);
	const offset = readOffset(parsed);

	let recomputedGolden: RunDetailDto["golden"] | undefined;
	if (recompute) {
		const runRecomputeWrite = async () => {
			const probesDir = resolveProbesDir(undefined, cwd);
			const [discovered, config] = await Promise.all([
				discoverProbes(probesDir),
				loadAqvenConfig(probesDir),
			]);
			const writer = await createPlatformJournalWriteDb(dbUrl);
			try {
				const initialRun = await getRun(writer, id);
				const runId = initialRun.runId;
				const probeDef = discovered.probes.get(initialRun.probeId)?.definition;
				const hasResultRow = (
					await writer.execute({
						sql: "SELECT 1 AS ok FROM artifacts WHERE run_id = ? AND name = 'result' LIMIT 1",
						args: [runId],
					})
				).rows[0];
				const blobDir = cwd ? path.join(cwd, ".aqven", "blobs") : undefined;

				if (!includeGolden) {
					await recomputeRunEvaluation(runId, {
						client: writer,
						probes: discovered.probes,
						config,
						...(blobDir ? { blobDir } : {}),
					});
					if (probeDef?.golden) {
						await deriveRunGoldenComparison({
							client: writer,
							runId,
							probeId: initialRun.probeId,
							probes: discovered.probes,
							config,
							embedder: projectEmbedderOf(config, probeDef.stability?.embedder),
							recompute: true,
						});
					}
				} else {
					if (hasResultRow && probeDef?.evaluate) {
						await recomputeRunEvaluation(runId, {
							client: writer,
							probes: discovered.probes,
							config,
							...(blobDir ? { blobDir } : {}),
						});
					}
					const recomputeCommand = `aqven run ${runId} --golden --recompute`;
					const derived = await deriveRunGoldenComparison({
						client: writer,
						runId,
						probeId: initialRun.probeId,
						probes: discovered.probes,
						config,
						embedder: projectEmbedderOf(config, probeDef?.stability?.embedder),
						recompute: true,
					});
					recomputedGolden =
						derived.status === "ok"
							? {
									state: derived.reportState,
									comparison: derived.comparison,
									computedAt: derived.computedAt,
									recomputeCommand,
								}
							: { status: derived.status, message: derived.message };
				}
			} finally {
				writer.close();
			}
		};

		if (includeGolden) {
			try {
				await runRecomputeWrite();
			} catch (error) {
				if (error instanceof JournalCliError && error.code !== "not_found") {
					throw error;
				}
				recomputedGolden = {
					status: "no_probe",
					message: `Could not load probe definitions for golden comparison: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		} else {
			await runRecomputeWrite();
		}
	}

	await withReadDb(dbUrl, async (client) => {
		const run = await getRun(client, id);
		const runId = run.runId;
		if (parsed.flags.has("--steps")) {
			run.steps = await listSteps(client, runId, limit, offset);
		}
		if (parsed.flags.has("--trace")) {
			const traceLimit = parsed.flags.has("--limit") ? limit : 500;
			run.trace = await getRunTrace(client, runId, {
				stepLimit: traceLimit,
				stepOffset: offset,
			});
		}
		if (parsed.flags.has("--attempts")) {
			run.attempts = await listAttempts(
				client,
				runId,
				{
					statuses: enumFilter(parsed, "--attempt-status", ATTEMPT_STATUSES),
					item: optionalValue(parsed, "--item"),
					stage: optionalValue(parsed, "--stage"),
				},
				limit,
				offset,
			);
		}
		if (parsed.flags.has("--checks") || (recompute && !includeGolden)) {
			run.checks = await listChecks(client, runId, limit, offset);
		}
		if (parsed.flags.has("--metrics") || (recompute && !includeGolden)) {
			run.metrics = await listMetrics(client, runId, limit, offset);
		}
		if (parsed.flags.has("--notes")) {
			run.notes = await listNotes(client, runId, limit, offset);
		}
		if (parsed.flags.has("--artifacts")) {
			run.artifacts = await listArtifacts(client, runId, limit, offset);
		}
		if (parsed.flags.has("--events")) {
			run.events = await listEvents(
				client,
				runId,
				stringFilter(parsed, "--event-type"),
				limit,
				offset,
			);
		}
		if (includeGolden) {
			if (recomputedGolden !== undefined) {
				run.golden = recomputedGolden;
			} else {
				// Same persisted report as the run page Golden tab (run-golden.ts).
				// Reads are read-only and show the state; --recompute is the explicit
				// write path, mirroring `aqven stability recompute <matrix>`.
				try {
					const probesDir = resolveProbesDir(undefined, cwd);
					const [discovered, config] = await Promise.all([
						discoverProbes(probesDir),
						loadAqvenConfig(probesDir),
					]);
					const probeDef = discovered.probes.get(run.probeId)?.definition;
					const embedder = projectEmbedderOf(
						config,
						probeDef?.stability?.embedder,
					);
					const recomputeCommand = `aqven run ${runId} --golden --recompute`;
					const report = await readRunGoldenReport({
						client,
						runId,
						probeId: run.probeId,
						probes: discovered.probes,
						embedder,
					});
					run.golden =
						report.state === "unavailable"
							? { status: report.status, message: report.message }
							: report.state === "not_computed"
								? { state: "not_computed", recomputeCommand }
								: {
										state: report.state,
										comparison: report.comparison,
										computedAt: report.computedAt,
										recomputeCommand,
									};
				} catch (error) {
					run.golden = {
						status: "no_probe",
						message: `Could not load probe definitions for golden comparison: ${error instanceof Error ? error.message : String(error)}`,
					};
				}
			}
		}

		const resultSelected = parsed.flags.has("--result");
		const inputSelected = parsed.flags.has("--input");
		const out = optionalValue(parsed, "--out");
		if (out && resultSelected === inputSelected) {
			throw invalidArgument(
				"--out requires exactly one of --result or --input",
			);
		}
		if (resultSelected) {
			const artifact = await getArtifact(client, runId, "result");
			if (out) run.out = await exportBody(out, artifact.raw);
			else run.result = bodyValue(artifact.raw, true);
		}
		if (inputSelected) {
			const input = await getRunInput(client, runId);
			if (out) run.out = await exportBody(out, input.raw);
			else run.input = input.value;
		}

		if (isJson(parsed)) io.log(JSON.stringify(envelope(run), null, 2));
		else printRun(run, io);
	});
	return 0;
}

const ATTEMPT_BODIES = [
	{ flag: "--input", column: "input_json", key: "inputBody", json: true },
	{ flag: "--prompt", column: "prompt", key: "promptBody", json: false },
	{
		flag: "--messages",
		column: "model_messages",
		key: "messagesBody",
		json: true,
	},
	{ flag: "--raw", column: "raw_output", key: "rawBody", json: false },
	{ flag: "--parsed", column: "parsed_output", key: "parsedBody", json: true },
	{
		flag: "--error-details",
		column: "error_details_json",
		key: "errorDetailsBody",
		json: true,
	},
	{ flag: "--usage", column: "usage_json", key: "usageBody", json: true },
] as const;

async function attemptCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const id = parsed.positionals[0];
	if (!id)
		throw invalidArgument("attempt <id> requires an id or unique prefix");
	await withReadDb(dbUrl, async (client) => {
		const attempt = await getAttempt(client, id);
		const selected = ATTEMPT_BODIES.filter((body) =>
			parsed.flags.has(body.flag),
		);
		const out = optionalValue(parsed, "--out");
		if (out && selected.length !== 1) {
			throw invalidArgument("--out requires exactly one attempt body selector");
		}
		if (selected.length > 0) {
			const bodies = await getAttemptBodies(client, attempt.attemptId);
			for (const selector of selected) {
				const value = bodies[selector.column];
				if (value === null || value === undefined) {
					throw new JournalCliError(
						"missing_body",
						`Attempt ${attempt.attemptId} has no ${selector.flag.slice(2)} body`,
					);
				}
				if (out) {
					attempt.out = await exportBody(out, value);
					continue;
				}
				Object.assign(attempt, {
					[selector.key]: bodyValue(value, selector.json),
				});
			}
		}
		if (isJson(parsed)) io.log(JSON.stringify(envelope(attempt), null, 2));
		else
			printAttempt(
				attempt,
				selected.map((selector) => selector.key),
				io,
			);
	});
	return 0;
}

async function artifactCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const [runId, name] = parsed.positionals;
	if (!runId || !name) {
		throw invalidArgument("artifact requires <run-id> <name>");
	}
	await withReadDb(dbUrl, async (client) => {
		const artifact = await getArtifact(client, runId, name);
		const { raw, ...dto } = artifact;
		const out = optionalValue(parsed, "--out");
		if (out) dto.out = await exportBody(out, raw);
		else dto.value = bodyValue(raw, true);
		if (isJson(parsed)) io.log(JSON.stringify(envelope(dto), null, 2));
		else if (dto.out) printOut(dto.out, io);
		else io.log(formatValue(dto.value));
	});
	return 0;
}

async function goldenListCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const limit = readLimit(parsed, DEFAULT_LIST_LIMIT);
	await withReadDb(dbUrl, async (client) => {
		const result = await listGoldenSets(client, limit);
		if (isJson(parsed)) {
			io.log(JSON.stringify(envelope(result.items, result.page), null, 2));
			return;
		}
		for (const set of result.items) printGoldenSet(set, io);
	});
	return 0;
}

async function goldenShowCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const nameOrId = parsed.positionals[0];
	if (!nameOrId) throw invalidArgument("golden show requires <name|golden-id>");
	const limit = readLimit(parsed, DEFAULT_DETAIL_LIMIT);
	const version = readVersion(parsed);
	await withReadDb(dbUrl, async (client) => {
		const set = await resolveGoldenSet(client, nameOrId, version);
		const detail: GoldenSetDetailDto = { ...set };
		let page: PageDto | null = null;
		const includeItems = parsed.flags.has("--items");
		const out = optionalValue(parsed, "--out");
		if (out && !includeItems) throw invalidArgument("--out requires --items");
		if (includeItems) {
			const items = await listGoldenItems(
				client,
				set.goldenId,
				enumFilter(parsed, "--verdict", VERDICTS),
				limit,
			);
			if (out) {
				page = items.page;
				detail.out = await exportBody(
					out,
					`${JSON.stringify(items.items, null, 2)}\n`,
				);
			} else {
				detail.items = items;
			}
		}
		if (isJson(parsed)) io.log(JSON.stringify(envelope(detail, page), null, 2));
		else {
			printGoldenSet(detail, io);
			if (detail.items) printCollection("items", detail.items, io);
			if (detail.out) printOut(detail.out, io);
			if (page?.hasMore) io.log(`… more golden items (limit ${page.limit})`);
		}
	});
	return 0;
}

async function goldenVerdictsCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const limit = readLimit(parsed, DEFAULT_LIST_LIMIT);
	await withReadDb(dbUrl, async (client) => {
		const run = optionalValue(parsed, "--run");
		const result = await listVerdicts(
			client,
			{
				runId: run ? await resolveJournalId(client, "run", run) : undefined,
				targetKind: optionalValue(parsed, "--kind"),
				targetKey: optionalValue(parsed, "--key"),
			},
			limit,
		);
		if (isJson(parsed)) {
			io.log(JSON.stringify(envelope(result.items, result.page), null, 2));
			return;
		}
		for (const verdict of result.items) {
			io.log(
				`${verdict.createdAt}  ${verdict.verdictId}  ${verdict.targetKind}/${verdict.targetKey}  ${verdict.verdict}  run=${verdict.runId ?? "—"}`,
			);
		}
	});
	return 0;
}

async function definitionsCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const limit = readLimit(parsed, DEFAULT_LIST_LIMIT);
	await withReadDb(dbUrl, async (client) => {
		const result = await listDefinitions(
			client,
			{
				probe: optionalValue(parsed, "--probe"),
				kind: singleEnumFilter(parsed, "--kind", DEFINITION_KINDS),
			},
			limit,
		);
		if (isJson(parsed)) {
			io.log(JSON.stringify(envelope(result.items, result.page), null, 2));
			return;
		}
		for (const definition of result.items) {
			io.log(
				`${definition.createdAt}  ${definition.hash}  ${definition.kind}  ${definition.id}@${definition.version}  contentBytes=${definition.contentDescriptor.bytes} graphBytes=${definition.graphDescriptor.bytes}`,
			);
		}
	});
	return 0;
}

async function definitionCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const hash = parsed.positionals[0];
	if (!hash) throw invalidArgument("definition requires <hash>");
	await withReadDb(dbUrl, async (client) => {
		const record = await getDefinition(client, hash);
		const { contentRaw, graphRaw, ...detail } = record;
		const contentSelected = parsed.flags.has("--content");
		const graphSelected = parsed.flags.has("--graph");
		if (contentSelected && graphSelected) {
			throw invalidArgument(
				"definition accepts only one of --content or --graph",
			);
		}
		const out = optionalValue(parsed, "--out");
		if (out && !contentSelected && !graphSelected) {
			throw invalidArgument("--out requires --content or --graph");
		}
		if (contentSelected) {
			if (out) detail.out = await exportBody(out, contentRaw);
			else detail.content = bodyValue(contentRaw, true);
		}
		if (graphSelected) {
			if (graphRaw === null || graphRaw === undefined) {
				throw new JournalCliError(
					"missing_body",
					`Definition ${record.hash} has no graph`,
				);
			}
			if (out) detail.out = await exportBody(out, graphRaw);
			else detail.graph = bodyValue(graphRaw, true);
		}
		if (isJson(parsed)) io.log(JSON.stringify(envelope(detail), null, 2));
		else printDefinition(detail, contentRaw, graphRaw, io);
	});
	return 0;
}

async function definitionDiffCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const [hashA, hashB] = parsed.positionals;
	if (!hashA || !hashB) {
		throw invalidArgument("definition diff requires <hash-a> <hash-b>");
	}
	await withReadDb(dbUrl, async (client) => {
		const [aRecord, bRecord] = await Promise.all([
			getDefinition(client, hashA),
			getDefinition(client, hashB),
		]);
		const diff = diffDefinitionContent(
			bodyValue(aRecord.contentRaw, true),
			bodyValue(bRecord.contentRaw, true),
		);
		const result: DefinitionDiffDto = {
			a: publicDefinition(aRecord),
			b: publicDefinition(bRecord),
			...diff,
		};
		if (isJson(parsed)) io.log(JSON.stringify(envelope(result), null, 2));
		else io.log(result.text);
	});
	return 0;
}

async function stepCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
	cwd?: string,
): Promise<number> {
	const id = parsed.positionals[0];
	if (!id) {
		throw invalidArgument(
			"step requires <step-row-id> or <run-id>:<step-id>[#<N>]",
		);
	}
	await withReadDb(dbUrl, async (client) => {
		const record = await getStep(client, id);
		const {
			inputRaw,
			outputRaw,
			runProbeId,
			runProbeHash: _runProbeHash,
			...detail
		} = record;
		const inputSelected = parsed.flags.has("--input");
		const outputSelected = parsed.flags.has("--output");
		const attemptsSelected = parsed.flags.has("--attempts");
		const out = optionalValue(parsed, "--out");
		if (out && Number(inputSelected) + Number(outputSelected) !== 1) {
			throw invalidArgument(
				"--out requires exactly one of --input or --output",
			);
		}
		if (inputSelected) {
			const body = await readFullStepBody(
				record.stepRowId,
				inputRaw,
				runProbeId,
				cwd,
			);
			if (out) detail.out = await exportBody(out, body);
			else detail.inputBody = bodyValue(body, true);
		}
		if (outputSelected) {
			const body = await readFullStepBody(
				record.stepRowId,
				outputRaw,
				runProbeId,
				cwd,
			);
			if (out) detail.out = await exportBody(out, body);
			else detail.outputBody = bodyValue(body, true);
		}
		if (attemptsSelected) {
			detail.attempts = await getStepAttempts(client, record);
		}
		if (isJson(parsed)) io.log(JSON.stringify(envelope(detail), null, 2));
		else printStep(detail, io);
	});
	return 0;
}

async function dbInfoCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	await withReadDb(dbUrl, async (client) => {
		const info = await getDbInfo(client, parsed.flags.has("--counts"));
		if (isJson(parsed)) io.log(JSON.stringify(envelope(info), null, 2));
		else {
			io.log(
				`schemaVersion=${info.schemaVersion} userVersion=${info.userVersion} journalMode=${info.journalMode}`,
			);
			if (info.counts) io.log(formatValue(info.counts));
		}
	});
	return 0;
}

function publicDefinition(record: DefinitionRecord): DefinitionDto {
	return {
		hash: record.hash,
		kind: record.kind,
		id: record.id,
		version: record.version,
		createdAt: record.createdAt,
		contentDescriptor: record.contentDescriptor,
		graphDescriptor: record.graphDescriptor,
	};
}

function printGoldenSet(set: GoldenSetDetailDto, io: Io): void {
	io.log(
		`${set.name}  version=${set.version}  status=${set.status}  goldenId=${set.goldenId}  items=${set.itemsCount}  created=${set.createdAt}`,
	);
}

function printDefinition(
	definition: DefinitionDetailDto,
	contentRaw: unknown,
	graphRaw: unknown,
	io: Io,
): void {
	io.log(
		`${definition.hash}  ${definition.kind}  ${definition.id}@${definition.version}  created=${definition.createdAt}`,
	);
	io.log(
		`  content: bytes=${definition.contentDescriptor.bytes} jsonValid=${definition.contentDescriptor.jsonValid}; graph: absent=${definition.graphDescriptor.absent} bytes=${definition.graphDescriptor.bytes}`,
	);
	if (definition.content !== undefined)
		io.log(formatValue(bodyValue(contentRaw, true)));
	if (definition.graph !== undefined)
		io.log(formatValue(bodyValue(graphRaw, true)));
	if (definition.out) printOut(definition.out, io);
}

function formatStepAttemptLine(attempt: StepAttemptDto): string {
	const model = attempt.modelObserved ?? attempt.modelRequested ?? "—";
	const provider = attempt.providerObserved
		? ` provider=${attempt.providerObserved}`
		: "";
	const duration =
		attempt.durationMs !== null ? ` ${attempt.durationMs}ms` : "";
	const cost =
		attempt.costUsd !== null ? ` $${attempt.costUsd.toFixed(4)}` : "";
	const error = attempt.error
		? ` [${attempt.error.code}]: ${attempt.error.message}`
		: "";
	return `attempt #${attempt.attemptSeq} (${attempt.attemptId}) ${attempt.status} model=${model}${provider}${duration}${cost}${error}`;
}

function formatRetryTraceLine(entry: StepRetryTraceEntry): string {
	const kind = entry.repair
		? `repair round ${entry.round ?? "?"}`
		: `attempt ${entry.attempt ?? "?"}${entry.maxRetries ? `/${entry.maxRetries}` : ""}`;
	const msg = entry.message ? `: ${entry.message}` : "";
	return `retry [${entry.class}] ${kind}${msg}`;
}

function formatFallbackLine(fb: StepFallbackEventDto): string {
	const code = fb.errorCode ? ` [${fb.errorCode}]` : "";
	const stage = fb.fallbackStage ? ` (${fb.fallbackStage})` : "";
	const msg = fb.message ? `: ${fb.message}` : "";
	return `fallback ${fb.fromModel} -> ${fb.nextModel ?? "none"}${code}${stage}${msg}`;
}

function formatDurationMs(durationMs: number | null): string {
	return durationMs === null ? "—" : `${durationMs}ms`;
}

function printStep(step: StepDetailDto, io: Io): void {
	io.log(
		`STEP ${step.stepRowId}  run=${step.runId}  step=${step.stepId}  type=${step.stepType}  status=${step.status}`,
	);
	io.log(
		`  input: absent=${step.input.absent} bytes=${step.input.bytes} jsonValid=${step.input.jsonValid ?? "—"}; output: absent=${step.output.absent} bytes=${step.output.bytes} jsonValid=${step.output.jsonValid ?? "—"}`,
	);
	if (
		step.parentStepRowId ||
		step.parentStepId ||
		step.iteration !== undefined
	) {
		io.log(
			`  hierarchy: parentStepId=${step.parentStepId ?? "—"} parentStepRowId=${step.parentStepRowId ?? "—"}${step.iteration !== undefined ? ` iteration=${step.iteration}` : ""}`,
		);
	}
	if (step.error) io.log(`  error=${step.error}`);
	if (step.retryTrace && step.retryTrace.length > 0) {
		for (const entry of step.retryTrace) {
			io.log(`  ${formatRetryTraceLine(entry)}`);
		}
	}
	if (step.fallbackEvents && step.fallbackEvents.length > 0) {
		for (const fb of step.fallbackEvents) {
			io.log(`  ${formatFallbackLine(fb)}`);
		}
	}
	if (step.attempts !== undefined) {
		io.log(`  attempts (${step.attempts.length}):`);
		for (const attempt of step.attempts) {
			io.log(`    ${formatStepAttemptLine(attempt)}`);
		}
	}
	if (step.inputBody !== undefined && step.outputBody !== undefined) {
		io.log("INPUT:");
		io.log(formatValue(step.inputBody));
		io.log("OUTPUT:");
		io.log(formatValue(step.outputBody));
	} else {
		if (step.inputBody !== undefined) io.log(formatValue(step.inputBody));
		if (step.outputBody !== undefined) io.log(formatValue(step.outputBody));
	}
	if (step.out) printOut(step.out, io);
}

async function matricesCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	const limit = readLimit(parsed, DEFAULT_LIST_LIMIT);
	const offset = readOffset(parsed);
	await withReadDb(dbUrl, async (client) => {
		const result = await listMatrices(
			client,
			optionalValue(parsed, "--probe"),
			limit,
			offset,
		);
		if (isJson(parsed)) {
			io.log(JSON.stringify(envelope(result.items, result.page), null, 2));
			return;
		}
		for (const matrix of result.items) {
			io.log(
				`${matrix.lastStartedAt}  ${matrix.matrixId}  runs=${matrix.runCount}  probes=${matrix.probeIds.join(",")}  report=${matrix.report?.computedAt ?? "not_computed"}`,
			);
		}
		if (result.page.hasMore) io.log(`… more matrices (limit ${limit})`);
	});
	return 0;
}

async function matrixCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
	cwd?: string,
): Promise<number> {
	const id = parsed.positionals[0];
	if (!id) throw invalidArgument("matrix <id> requires an id or unique prefix");
	const limit = readLimit(parsed, DEFAULT_DETAIL_LIMIT);
	const offset = readOffset(parsed);
	const explicitSlice =
		parsed.flags.has("--limit") || parsed.flags.has("--offset");
	await withReadDb(dbUrl, async (client) => {
		const matrixId = await resolveJournalId(client, "matrix", id);
		const summary = await getMatrixSummary(client, matrixId);
		const { report: _reportMetadata, ...matrixHeader } = summary;
		const detail: MatrixDetailDto = {
			...matrixHeader,
			reportState: "not_computed",
			recomputeCommand:
				summary.runCount === 0 ? null : `aqven stability recompute ${matrixId}`,
		};
		if (summary.report) {
			const saved = await getStoredStabilityReport(client, matrixId);
			let payload = saved.payload;
			detail.reportState = "stale";
			detail.storedReport = {
				fingerprint: saved.fingerprint,
				computedAt: saved.computedAt,
				currentFingerprint: null,
			};
			if (summary.runCount === 0) {
				detail.reportStateReason =
					"No runs remain for this matrix; showing the saved report without a current fingerprint";
			} else {
				try {
					const probesDir = resolveProbesDir(undefined, cwd);
					const [discovered, config] = await Promise.all([
						discoverProbes(probesDir),
						loadAqvenConfig(probesDir),
					]);
					const stored = await readStabilityReport(matrixId, {
						client,
						probes: discovered.probes,
						config,
					});
					detail.reportState = stored.state;
					if (stored.state !== "not_computed") {
						payload = stored.stored.payload;
						detail.storedReport.currentFingerprint = stored.currentFingerprint;
					}
				} catch (error) {
					detail.reportState = "stale";
					detail.reportStateReason = `Saved report shown; current fingerprint unavailable: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			if (parsed.flags.has("--infra")) detail.infra = payload.report.infra;
			if (parsed.flags.has("--report")) {
				detail.report = payload.report;
				detail.goldenReport = payload.goldenReport ?? null;
			}
			if (parsed.flags.has("--items")) {
				if (Array.isArray(payload.itemAnalysis) && explicitSlice) {
					const sliced = payload.itemAnalysis.slice(offset, offset + limit);
					detail.items = sliced;
					detail.itemsPage = {
						limit,
						...(offset > 0 ? { offset } : {}),
						returned: sliced.length,
						hasMore: offset + sliced.length < payload.itemAnalysis.length,
					};
				} else {
					detail.items = payload.itemAnalysis;
				}
			}
		}
		if (parsed.flags.has("--runs")) {
			detail.runs = await listRuns(client, { matrix: matrixId }, limit, offset);
		}
		if (isJson(parsed)) io.log(JSON.stringify(envelope(detail), null, 2));
		else printMatrix(detail, io);
	});
	return 0;
}

async function finalizeCommand(
	parsed: JournalCommandArgs,
	dbUrl: string | undefined,
	io: Io,
): Promise<number> {
	if (parsed.positionals[0] !== "finalize") {
		throw invalidArgument(
			"run finalize requires <id> --orphaned --reason <text> [--status error|aborted]",
		);
	}
	const id = parsed.positionals[1];
	if (!id) throw invalidArgument("run finalize requires a run id or prefix");
	if (parsed.flags.get("--orphaned") !== "true") {
		throw invalidArgument(
			"run finalize requires explicit --orphaned (a false value is not consent)",
		);
	}
	const reason = optionalValue(parsed, "--reason")?.trim();
	if (!reason)
		throw invalidArgument("run finalize requires a non-empty --reason");
	const yes = parsed.flags.get("--yes");
	if (yes !== undefined && yes !== "true") {
		throw invalidArgument(
			"--yes must be a bare flag; false is not apply consent",
		);
	}
	const apply = yes === "true";
	const terminalStatus = optionalValue(parsed, "--status") ?? "error";
	if (terminalStatus !== "error" && terminalStatus !== "aborted") {
		throw invalidArgument("--status must be error or aborted");
	}
	const plan = apply
		? await applyFinalize(dbUrl, id, reason, terminalStatus)
		: await withReadDb(dbUrl, (client) =>
				finalizePlan(client, id, reason, false, terminalStatus),
			);
	if (isJson(parsed)) io.log(JSON.stringify(envelope(plan), null, 2));
	else {
		io.log(
			`${apply ? "finalized" : "dry-run"} run=${plan.runId} previousStatus=${plan.previousStatus} reason=${JSON.stringify(reason)}`,
		);
		io.log(
			`${apply ? "updated" : "would update"}: run=${plan.wouldUpdate.run} attempts=${plan.wouldUpdate.attemptIds.length} steps=${plan.wouldUpdate.stepIds.length} audit=${plan.auditEvent.type}`,
		);
		if (!apply) io.log("re-run with --yes to apply in one transaction");
	}
	return 0;
}

async function finalizePlan(
	client: Client | import("@libsql/client").Transaction,
	id: string,
	reason: string,
	applied: boolean,
	terminalStatus: "error" | "aborted" = "error",
): Promise<FinalizeDto> {
	const runId = await resolveJournalId(client as Client, "run", id);
	const run = await client.execute({
		sql: "SELECT status FROM runs WHERE run_id = ?",
		args: [runId],
	});
	const status = run.rows[0]?.status;
	if (status === undefined) {
		throw new JournalCliError("not_found", `Run "${runId}" not found`);
	}
	assertFinalizable(String(status), runId, terminalStatus);
	const [attempts, steps] = await Promise.all([
		client.execute({
			sql: "SELECT attempt_id FROM attempts WHERE run_id = ? AND status = 'running' ORDER BY attempt_id",
			args: [runId],
		}),
		client.execute({
			sql: "SELECT step_row_id FROM steps WHERE run_id = ? AND status = 'running' ORDER BY step_row_id",
			args: [runId],
		}),
	]);
	return {
		runId,
		orphaned: true,
		reason,
		applied,
		previousStatus: String(status),
		wouldUpdate: {
			run: true,
			attemptIds: attempts.rows.map((row) => String(row.attempt_id)),
			stepIds: steps.rows.map((row) => String(row.step_row_id)),
		},
		auditEvent: { type: "run_orphaned_finalized" },
	};
}

async function applyFinalize(
	dbUrl: string | undefined,
	id: string,
	reason: string,
	terminalStatus: "error" | "aborted" = "error",
): Promise<FinalizeDto> {
	const client = await createPlatformJournalWriteDb(dbUrl);
	try {
		const runId = await resolveJournalId(client, "run", id);
		const transaction = await client.transaction("write");
		try {
			const plan = await finalizePlan(
				transaction,
				runId,
				reason,
				true,
				terminalStatus,
			);
			const finishedAt = new Date().toISOString();
			const error = `orphaned: ${reason}`;
			await transaction.execute({
				sql: `UPDATE attempts SET status = 'error', error = ?
				      WHERE run_id = ? AND status = 'running'`,
				args: [error, runId],
			});
			await transaction.execute({
				sql: `UPDATE steps SET status = 'error', error = ?, finished_at = ?
				      WHERE run_id = ? AND status = 'running'`,
				args: [error, finishedAt, runId],
			});
			const updated = await transaction.execute({
				sql: `UPDATE runs SET status = ?, error = ?, finished_at = ?
				      WHERE run_id = ? AND status IN ('running', 'evaluating', 'aborted')`,
				args: [terminalStatus, error, finishedAt, runId],
			});
			if (updated.rowsAffected !== 1) {
				throw new JournalCliError(
					"terminal_run",
					`Run ${runId} changed before finalization; no changes applied`,
				);
			}
			await transaction.execute({
				sql: `INSERT INTO run_events (run_id, type, payload_json)
				      VALUES (?, 'run_orphaned_finalized', ?)`,
				args: [
					runId,
					JSON.stringify({
						schemaVersion: 1,
						orphaned: true,
						reason,
						previousStatus: plan.previousStatus,
						attemptIds: plan.wouldUpdate.attemptIds,
						stepIds: plan.wouldUpdate.stepIds,
					}),
				],
			});

			const tablesRes = await transaction.execute(
				`SELECT name FROM sqlite_master
				 WHERE type = 'table' AND name IN ('pipeline_runs', 'pipeline_stage_results', 'batch_jobs')`,
			);
			const tableNames = new Set(tablesRes.rows.map((r) => String(r.name)));
			if (tableNames.has("pipeline_stage_results")) {
				await transaction.execute({
					sql: `UPDATE pipeline_stage_results
					      SET status = 'error', error = ?, finished_at = ?
					      WHERE run_id = ? AND status = 'running'`,
					args: [error, finishedAt, runId],
				});
			}
			if (tableNames.has("pipeline_runs")) {
				const runColsRes = await transaction.execute("PRAGMA table_info(runs)");
				const hasPipelineRunCol = runColsRes.rows.some(
					(r) => String(r.name) === "pipeline_run_id",
				);
				if (hasPipelineRunCol) {
					const prLookup = await transaction.execute({
						sql: "SELECT pipeline_run_id FROM runs WHERE run_id = ?",
						args: [runId],
					});
					const pipelineRunId = prLookup.rows[0]?.pipeline_run_id;
					if (typeof pipelineRunId === "string" && pipelineRunId.length > 0) {
						const siblingRuns = (
							await transaction.execute({
								sql: `SELECT r.run_id, r.status, r.suspend_json
								      FROM runs r
								      JOIN pipeline_runs pr ON pr.pipeline_run_id = r.pipeline_run_id
								      WHERE r.pipeline_run_id = ? AND r.probe_id = pr.pipeline_id`,
								args: [pipelineRunId],
							})
						).rows;
						const waitingRunIds = new Set<string>();
						if (tableNames.has("pipeline_stage_results")) {
							const wbRes = await transaction.execute({
								sql: `SELECT DISTINCT run_id FROM pipeline_stage_results
								      WHERE pipeline_run_id = ? AND status = 'waiting_batch'`,
								args: [pipelineRunId],
							});
							for (const row of wbRes.rows) {
								waitingRunIds.add(String(row.run_id));
							}
						}
						let openBatchJobs = 0;
						if (tableNames.has("batch_jobs")) {
							const bjRes = await transaction.execute({
								sql: `SELECT COUNT(*) AS n FROM batch_jobs
								      WHERE pipeline_run_id = ?
								        AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
								args: [pipelineRunId],
							});
							openBatchJobs = Number(bjRes.rows[0]?.n ?? 0);
						}
						let runningCount = 0;
						let waitingBatchCount = 0;
						let suspendedCount = 0;
						let errorCount = 0;
						let abortedCount = 0;
						for (const sRow of siblingRuns) {
							const st = String(sRow.status);
							const rid = String(sRow.run_id);
							let isWaitingBatch = waitingRunIds.has(rid);
							if (!isWaitingBatch && st === "suspended" && sRow.suspend_json) {
								try {
									const snap = JSON.parse(String(sRow.suspend_json)) as {
										reasonCode?: unknown;
									};
									if (snap.reasonCode === "waiting_batch") {
										isWaitingBatch = true;
									}
								} catch {
									// ignore malformed suspend_json
								}
							}
							if (st === "done") continue;
							if (isWaitingBatch) waitingBatchCount += 1;
							else if (st === "suspended") suspendedCount += 1;
							else if (st === "error") errorCount += 1;
							else if (st === "aborted") abortedCount += 1;
							else runningCount += 1;
						}
						const nextCampaignStatus =
							runningCount > 0
								? "running"
								: waitingBatchCount > 0 || openBatchJobs > 0
									? "waiting_batch"
									: suspendedCount > 0
										? "suspended"
										: errorCount > 0
											? "error"
											: abortedCount > 0
												? "aborted"
												: "done";
						const isTerminalCampaign =
							nextCampaignStatus !== "running" &&
							nextCampaignStatus !== "waiting_batch" &&
							nextCampaignStatus !== "suspended";
						await transaction.execute({
							sql: `UPDATE pipeline_runs
							      SET status = ?, finished_at = ?
							      WHERE pipeline_run_id = ?`,
							args: [
								nextCampaignStatus,
								isTerminalCampaign ? finishedAt : null,
								pipelineRunId,
							],
						});
					}
				}
			}

			await transaction.commit();
			return plan;
		} finally {
			transaction.close();
		}
	} finally {
		client.close();
	}
}

function assertFinalizable(
	status: string,
	runId: string,
	terminalStatus: "error" | "aborted",
): void {
	if (
		status === "running" ||
		status === "evaluating" ||
		(status === "aborted" && terminalStatus === "aborted")
	) {
		return;
	}
	throw new JournalCliError(
		"terminal_run",
		`Run ${runId} is already terminal (status=${status}); orphan finalization refused`,
	);
}

async function exportBody(outPath: string, value: unknown): Promise<OutDto> {
	const target = path.resolve(outPath);
	const bytes = bodyBytes(value);
	await writeFile(target, bytes);
	return {
		path: target,
		bytes: bytes.length,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
}

function readLimit(parsed: JournalCommandArgs, fallback: number): number {
	const raw = parsed.flags.get("--limit");
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
		throw invalidArgument(`--limit must be an integer 1..${MAX_LIMIT}`);
	}
	return value;
}

function readOffset(parsed: JournalCommandArgs): number {
	const raw = parsed.flags.get("--offset");
	if (raw === undefined) return 0;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) {
		throw invalidArgument("--offset must be a non-negative integer");
	}
	return value;
}

function readVersion(parsed: JournalCommandArgs): number | undefined {
	const raw = parsed.flags.get("--version");
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1) {
		throw invalidArgument("--version must be a positive integer");
	}
	return value;
}

function optionalValue(
	parsed: JournalCommandArgs,
	flag: string,
): string | undefined {
	const value = parsed.flags.get(flag);
	if (value === "true") {
		if (flag === "--matrix") return value;
		throw invalidArgument(`${flag} requires a value`);
	}
	return value;
}

function enumFilter(
	parsed: JournalCommandArgs,
	flag: string,
	domain: readonly string[],
): string[] | undefined {
	const values = stringFilter(parsed, flag);
	if (!values) return undefined;
	for (const value of values) {
		if (!domain.includes(value)) {
			throw invalidArgument(
				`${flag} expects ${domain.join("|")} (comma-separated); got "${value}"`,
			);
		}
	}
	return values;
}

function singleEnumFilter(
	parsed: JournalCommandArgs,
	flag: string,
	domain: readonly string[],
): string | undefined {
	const values = enumFilter(parsed, flag, domain);
	if (values && values.length !== 1) {
		throw invalidArgument(`${flag} accepts exactly one value`);
	}
	return values?.[0];
}

function stringFilter(
	parsed: JournalCommandArgs,
	flag: string,
): string[] | undefined {
	const raw = parsed.flags.get(flag);
	if (raw === undefined) return undefined;
	if (raw === "true") throw invalidArgument(`${flag} requires a value`);
	const values = raw.split(",").map((value) => value.trim());
	if (values.some((value) => !value)) {
		throw invalidArgument(`${flag} contains an empty value`);
	}
	return [...new Set(values)];
}

function sinceFilter(parsed: JournalCommandArgs): string | undefined {
	const raw = optionalValue(parsed, "--since");
	if (!raw) return undefined;
	const time = new Date(raw);
	if (!Number.isFinite(time.getTime())) {
		throw invalidArgument(`--since must be an ISO date/time; got "${raw}"`);
	}
	return time.toISOString();
}

function isJson(parsed: JournalCommandArgs): boolean {
	return parsed.flags.has("--json");
}

function printRun(run: RunDetailDto, io: Io): void {
	io.log(`RUN ${run.runId}`);
	io.log(
		`  probe=${run.probeId} kind=${run.kind} status=${run.status} hash=${run.probeHash}`,
	);
	io.log(
		`  dataset=${run.datasetRef} model=${run.modelRequested ?? "—"} started=${run.startedAt} finished=${run.finishedAt ?? "—"}`,
	);
	io.log(`  policy=${formatValue(run.policy)}`);
	io.log(`  lineage=${formatValue(run.lineage)}`);
	io.log(`  stats=${formatValue(run.stats)}`);
	if (run.error) io.log(`  error=${run.error}`);
	if (run.trace !== undefined) printRunTrace(run.trace, io);
	for (const [name, value] of Object.entries({
		steps: run.steps,
		attempts: run.attempts,
		checks: run.checks,
		metrics: run.metrics,
		notes: run.notes,
		artifacts: run.artifacts,
		events: run.events,
	})) {
		if (value) printCollection(name, value, io);
	}
	if (run.golden !== undefined) printRunGolden(run.golden, io);
	if (run.result !== undefined) {
		io.log("RESULT:");
		io.log(formatValue(run.result));
	}
	if (run.input !== undefined) {
		io.log("INPUT:");
		io.log(formatValue(run.input));
	}
	if (run.out) printOut(run.out, io);
}

function printRunTrace(trace: RunTraceDto, io: Io): void {
	io.log(
		`TRACE run=${trace.runId} probe=${trace.probeId} status=${trace.status} duration=${formatDurationMs(trace.durationMs)} cost=$${trace.totalCostUsd.toFixed(4)} steps=${trace.stepCount} attempts=${trace.attemptCount} retries=${trace.retryCount} fallbacks=${trace.fallbackCount}`,
	);
	for (let index = 0; index < trace.steps.length; index += 1) {
		printTraceNode(
			trace.steps[index],
			"",
			index === trace.steps.length - 1,
			io,
		);
	}
	if (trace.unassignedAttempts.length > 0) {
		io.log(`UNASSIGNED ATTEMPTS (${trace.unassignedAttempts.length}):`);
		for (const attempt of trace.unassignedAttempts) {
			io.log(`  ${formatStepAttemptLine(attempt)}`);
		}
	}
	if (trace.keyEvents.length > 0) {
		io.log(`KEY EVENTS (${trace.keyEvents.length}):`);
		for (const event of trace.keyEvents) {
			io.log(
				`  [${event.createdAt}] ${event.type}: ${formatValue(event.payload).replace(/\s+/g, " ").slice(0, 160)}`,
			);
		}
	}
}

function printTraceNode(
	node: RunTraceStepNodeDto,
	prefix: string,
	isLast: boolean,
	io: Io,
): void {
	const branch = isLast ? "└── " : "├── ";
	const childPrefix = `${prefix}${isLast ? "    " : "│   "}`;
	const parts = [
		`${node.stepId} [${node.stepType}]`,
		node.iteration !== undefined ? `iter=${node.iteration}` : undefined,
		`status=${node.status}`,
		formatDurationMs(node.durationMs),
		node.costUsd > 0 ? `cost=$${node.costUsd.toFixed(4)}` : undefined,
		node.attemptCount > 0 ? `attempts=${node.attemptCount}` : undefined,
		node.retryTrace?.length ? `retries=${node.retryTrace.length}` : undefined,
		node.fallbackEvents?.length
			? `fallbacks=${node.fallbackEvents.length}`
			: undefined,
		node.parentStepId ? `parent=${node.parentStepId}` : undefined,
		node.errorCodes.length > 0
			? `errors=[${node.errorCodes.join(",")}]`
			: undefined,
	].filter((part): part is string => Boolean(part));
	io.log(`${prefix}${branch}${parts.join("  ")}`);
	const detailPrefix = `${childPrefix}`;
	if (node.error) {
		io.log(`${detailPrefix}error: ${node.error}`);
	}
	for (const attempt of node.attempts ?? []) {
		io.log(`${detailPrefix}${formatStepAttemptLine(attempt)}`);
	}
	for (const retry of node.retryTrace ?? []) {
		io.log(`${detailPrefix}${formatRetryTraceLine(retry)}`);
	}
	for (const fb of node.fallbackEvents ?? []) {
		io.log(`${detailPrefix}${formatFallbackLine(fb)}`);
	}
	for (let index = 0; index < node.children.length; index += 1) {
		printTraceNode(
			node.children[index],
			childPrefix,
			index === node.children.length - 1,
			io,
		);
	}
}

function printRunGolden(
	golden: NonNullable<RunDetailDto["golden"]>,
	io: Io,
): void {
	if ("status" in golden) {
		io.log(`GOLDEN: unavailable (${golden.status}) — ${golden.message}`);
		return;
	}
	if (golden.state === "not_computed") {
		io.log(
			`GOLDEN state=not_computed — no persisted run-vs-golden report; recompute: ${golden.recomputeCommand}`,
		);
		return;
	}
	const cmp: RunGoldenComparisonDto = golden.comparison;
	const staleHint =
		golden.state === "stale"
			? ` — inputs changed since this save; recompute: ${golden.recomputeCommand}`
			: "";
	io.log(
		`GOLDEN state=${golden.state} computedAt=${golden.computedAt}${staleHint} target=${cmp.goldenTarget} coverage=${cmp.totals.matched}/${cmp.totals.golden} missing=${cmp.totals.missing} runOnly=${cmp.totals.runOnlyClusters} linkedRunOnly=${cmp.totals.runOnlyLinked}${cmp.embeddingModel ? ` embedder=${cmp.embeddingModel}` : ""}`,
	);
	for (const field of cmp.fields) {
		io.log(
			`  field ${field.field}: agreement=${field.passed}/${cmp.totals.golden} missing=${field.missing} rule=${field.type} threshold=${field.threshold}`,
		);
	}
	for (const row of cmp.rows) {
		if (row.matched) continue;
		const failed = row.fieldScores
			.filter((entry) => !entry.passed)
			.map(
				(entry) =>
					`${entry.field} ${entry.score.toFixed(3)}<${entry.threshold}`,
			)
			.join(" ");
		io.log(
			`  missing "${row.goldenText}" nearest=${row.candidateText === null ? "—" : `"${row.candidateText}"`} score=${row.nearestScore?.toFixed(3) ?? "—"}${row.candidateRunOnlyIndex === null ? "" : " (in run-only)"}${failed ? ` failed: ${failed}` : ""}`,
		);
	}
	for (const cluster of cmp.runOnly) {
		for (const link of cluster.nearestOf) {
			io.log(
				`  run-only "${cluster.text}" ↔ nearest of missing "${link.goldenText}" score=${link.score.toFixed(3)}`,
			);
		}
	}
	const partition = cmp.partition;
	if (partition !== null) {
		if (partition.status === "ok") {
			io.log(
				`  partition: ari=${partition.ari.toFixed(3)} universe=${partition.universeSize} runClusters=${partition.runClusters} goldenClusters=${partition.goldenClusters} entityJaccard mean=${partition.meanEntityJaccard.toFixed(3)} min=${partition.minEntityJaccard.toFixed(3)}${partition.degenerate ? " degenerate" : ""}`,
			);
			for (const entity of partition.entities) {
				if (entity.jaccard === 1) continue;
				io.log(
					`  partition entity "${entity.entityId}" jaccard=${entity.jaccard.toFixed(3)}${entity.goldenOnlyNeighbors.length > 0 ? ` goldenOnly=[${entity.goldenOnlyNeighbors.join(", ")}]` : ""}${entity.runOnlyNeighbors.length > 0 ? ` runOnly=[${entity.runOnlyNeighbors.join(", ")}]` : ""}`,
				);
			}
		} else {
			io.log(`  partition: ${partition.status} — ${partition.message}`);
		}
	}
}

function printAttempt(
	attempt: AttemptDetailDto,
	selected: readonly string[],
	io: Io,
): void {
	io.log(`ATTEMPT ${attempt.attemptId}`);
	io.log(
		`  run=${attempt.runId} stage=${attempt.stage ?? "—"} item=${attempt.itemKey ?? "—"} status=${attempt.status} seq=${attempt.attemptSeq}`,
	);
	io.log(
		`  model=${attempt.modelRequested ?? "—"} observed=${attempt.modelObserved ?? "—"} provider=${attempt.providerObserved ?? "—"} finish=${attempt.finishReason ?? "—"} durationMs=${attempt.durationMs ?? "—"}`,
	);
	if (attempt.error) io.log(`  error=${attempt.error}`);
	for (const [name, descriptor] of Object.entries({
		input: attempt.input,
		prompt: attempt.prompt,
		messages: attempt.messages,
		raw: attempt.raw,
		parsed: attempt.parsed,
		errorDetails: attempt.errorDetails,
		usage: attempt.usage,
	})) {
		io.log(
			`  ${name}: absent=${descriptor.absent} bytes=${descriptor.bytes} jsonValid=${descriptor.jsonValid ?? "—"}`,
		);
	}
	for (const key of selected) {
		const value = attempt[key as keyof AttemptDetailDto];
		if (value === undefined) continue;
		io.log(`${key}:`);
		io.log(formatValue(value));
	}
	if (attempt.out) printOut(attempt.out, io);
}

function partitionSummary(report: unknown): string | undefined {
	const value = (report as { partitionReport?: unknown } | undefined)
		?.partitionReport;
	if (!value || typeof value !== "object") return undefined;
	const status = (value as { status?: unknown }).status;
	if (status === "ok") {
		const partition = value as Extract<PartitionReport, { status: "ok" }>;
		return `PARTITION: status=ok runs=${partition.runIds.length} universe=${partition.universeSize} pairs=${partition.pairCount} ARI mean=${partition.ari.mean.toFixed(3)} min=${partition.ari.min.toFixed(3)} max=${partition.ari.max.toFixed(3)} exact=${(partition.exactPairRate * 100).toFixed(1)}% (${partition.exactPairs}/${partition.pairCount}) degenerate=${partition.degeneratePairs}`;
	}
	if (status === "not_applicable") {
		const partition = value as Extract<
			PartitionReport,
			{ status: "not_applicable" }
		>;
		return `PARTITION: status=not_applicable reason=${partition.reason} runs=${partition.runIds.length} universe=${partition.universeSize}`;
	}
	if (status === "measurement_error") {
		const partition = value as Extract<
			PartitionReport,
			{ status: "measurement_error" }
		>;
		return `PARTITION: status=measurement_error runs=${partition.runIds.length} errors=${partition.errors.length}`;
	}
	return `PARTITION: status=${String(status)}`;
}

function printMatrix(matrix: MatrixDetailDto, io: Io): void {
	io.log(
		`MATRIX ${matrix.matrixId} runs=${matrix.runCount} probes=${matrix.probeIds.join(",")} reportState=${matrix.reportState}`,
	);
	if (matrix.storedReport) {
		io.log(
			`  computedAt=${matrix.storedReport.computedAt} fingerprint=${matrix.storedReport.fingerprint}`,
		);
	}
	if (matrix.reportStateReason) io.log(`  note: ${matrix.reportStateReason}`);
	if (matrix.reportState !== "fresh")
		io.log(`  next: ${matrix.recomputeCommand}`);
	const partition = partitionSummary(matrix.report);
	if (partition) io.log(partition);
	if (matrix.runs) printCollection("runs", matrix.runs, io);
	for (const [name, value] of Object.entries({
		infra: matrix.infra,
		report: matrix.report,
		goldenReport: matrix.goldenReport,
		items: matrix.items,
	})) {
		if (value !== undefined) {
			io.log(`${name.toUpperCase()}:`);
			io.log(formatValue(value));
		}
	}
}

function printCollection(
	name: string,
	value: CollectionDto<unknown>,
	io: Io,
): void {
	io.log(
		`${name.toUpperCase()} (${value.items.length}${value.page.hasMore ? ", more" : ""}):`,
	);
	io.log(formatValue(value.items));
}

function printOut(out: OutDto, io: Io): void {
	io.log(`out: path=${out.path} bytes=${out.bytes} sha256=${out.sha256}`);
}

function formatValue(value: unknown): string {
	return typeof value === "string"
		? value
		: (JSON.stringify(value, null, 2) ?? "null");
}
