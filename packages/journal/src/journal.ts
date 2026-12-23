import { randomUUID } from "node:crypto";
import {
	AqvenStateError,
	contentHash,
	currentScope,
	stableStringify,
} from "@aqven/core";
import type {
	AttemptStatus,
	CheckStatus,
	DefinitionKind,
	PipelineExecutionMode,
	PipelineNodeKind,
	PipelineRunStatus,
	PipelineStageStatus,
	RunKind,
	RunStatus,
	StageCheckPolicy,
	StepStatus,
} from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	type MediaBlobWriter,
	createFsMediaBlobWriter,
	offloadMediaInValue,
} from "./blobs";
import {
	type ComparableItem,
	type EqualityFn,
	compareItems,
	exactEquality,
} from "./compare";
import { GoldenSetNotFoundError } from "./errors";
import { GoldenStore } from "./golden";

export type {
	AttemptStatus,
	DefinitionKind,
	PipelineExecutionMode,
	PipelineNodeKind,
	PipelineRunStatus,
	PipelineStageStatus,
	RunKind,
	RunStatus,
	StageCheckPolicy,
	StepStatus,
};

export interface RunSuspensionSnapshot {
	stepId?: string;
	stageId?: string;
	reason?: string;
	reasonCode?: string;
	suspendData?: unknown;
	availableActions?: string[];
	suspendedAt: string;
	childExecutionId?: string;
	childWorkflowId?: string;
}

export interface StartRunInput {
	probeHash: string;
	probeId: string;
	kind: RunKind;
	datasetRef: string;
	input: unknown;
	resolvedPolicy: unknown;
	modelRequested?: string;
	matrixId?: string;
	pipelineRunId?: string;
	pipelineId?: string;
	itemKey?: string;
	itemLabel?: string;
	variant?: Record<string, unknown>;
	gitSha?: string;
}

export interface StartPipelineRunInput {
	pipelineRunId?: string;
	pipelineHash: string;
	pipelineId: string;
	kind: RunKind;
	datasetRef: string;
	mode: PipelineExecutionMode;
	onCheckFail: StageCheckPolicy;
	concurrency: number;
	itemsTotal: number;
	batchMode?: "none" | "attached" | "detach";
	parentPipelineRunId?: string;
	gitSha?: string;
}

export interface StartPipelineStageInput {
	pipelineRunId: string;
	runId: string;
	itemKey: string;
	stageId: string;
	nodeKind: PipelineNodeKind;
	probeId?: string;
}

export interface FinishPipelineStageInput extends StartPipelineStageInput {
	status: Exclude<PipelineStageStatus, "running">;
	checks?: Array<{ name: string; status: CheckStatus; details?: unknown }>;
	metrics?: Record<string, unknown>;
	suspend?: RunSuspensionSnapshot | null;
	outputSummary?: unknown;
	error?: string | null;
	durationMs?: number;
	inputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
}

export interface StartAttemptInput {
	runId: string;
	stepRowId?: string;
	stageId?: string;
	passId?: string;
	stage?: string;
	itemKey?: string;
	agentName?: string;
	modelRequested?: string;
	input?: unknown;
	prompt?: string;
	modelMessages?: unknown;
}

export interface CompleteAttemptInput {
	rawOutput?: string;
	parsedOutput?: unknown;
	finishReason?: string;
	usage?: unknown;
	modelObserved?: string;
	providerObserved?: string;
}

/** Owner smoke acceptance — a separate append-only entity (owner §8.5,
 * 24.11): reviewer/acceptedAt/rationale/smokeRunId/probeHash/dataset. The
 * launch gate reads the latest record; the ui_smoke_accepted event remains
 * as the audit trail. */
export interface AcceptanceInput {
	probeId: string;
	probeHash: string;
	datasetRef: string;
	smokeRunId: string;
	reviewer: string;
	rationale: string;
}

export interface AcceptanceRecord extends AcceptanceInput {
	acceptanceId: string;
	acceptedAt: string;
}

const STEP_PAYLOAD_CAP = 256 * 1024;
const STEP_HEAD_PREVIEW_CAP = 4 * 1024;

function nowIso(): string {
	return new Date().toISOString();
}

/** Numeric leafs of a metric payload, keyed by dotted path. */
function flattenNumbers(
	value: unknown,
	prefix: string,
	out: Map<string, number>,
): void {
	if (typeof value === "number" && Number.isFinite(value)) {
		out.set(prefix, value);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) =>
			flattenNumbers(item, `${prefix}.${index}`, out),
		);
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			flattenNumbers(child, `${prefix}.${key}`, out);
		}
	}
}

/** Compact definition diff for iteration notes (version, graph steps, keys). */
function diffDefinitions(
	prev: Record<string, unknown>,
	curr: Record<string, unknown>,
): string {
	const parts: string[] = [];
	if (prev.version !== curr.version) {
		parts.push(`version ${String(prev.version)}→${String(curr.version)}`);
	}
	const prevNodes = nodeIdsOf(prev.graph);
	const currNodes = nodeIdsOf(curr.graph);
	const added = currNodes.filter((id) => !prevNodes.includes(id));
	const removed = prevNodes.filter((id) => !currNodes.includes(id));
	if (added.length > 0) parts.push(`steps added: ${added.join(", ")}`);
	if (removed.length > 0) parts.push(`steps removed: ${removed.join(", ")}`);
	const changedKeys = Object.keys(curr).filter(
		(key) =>
			key !== "version" &&
			key !== "graph" &&
			key !== "description" &&
			JSON.stringify(prev[key]) !== JSON.stringify(curr[key]),
	);
	if (changedKeys.length > 0) {
		parts.push(`changed: ${changedKeys.join(", ")}`);
	}
	return parts.length > 0
		? parts.join("; ")
		: "definition changed (content hash differs)";
}

function nodeIdsOf(graph: unknown): string[] {
	if (!graph || typeof graph !== "object") return [];
	const nodes = (graph as { nodes?: unknown }).nodes;
	if (!Array.isArray(nodes)) return [];
	return nodes
		.map((node) =>
			node && typeof node === "object"
				? String((node as { id?: unknown }).id)
				: "",
		)
		.filter(Boolean);
}

/** Writes full step payloads that exceed the DB size cap to disk (files are the
 * canonical source of truth; the DB stores a head preview + relative file path
 * rendered lazily by Studio). Without a writer, only the head marker is stored. */
export type StepIoWriter = (args: {
	runId: string;
	stepRowId: string;
	kind: "input" | "output";
	payloadJson: string;
}) => Promise<string>;

export interface JournalOptions {
	stepIoWriter?: StepIoWriter;
	mediaBlobWriter?: MediaBlobWriter;
	blobsDir?: string;
}

export const UNRECOVERED_RUNAWAY_ATTEMPT_SQL = `
	attempts.finish_reason = 'length'
	AND NOT EXISTS (
		SELECT 1 FROM attempts a2
		WHERE a2.run_id = attempts.run_id
		  AND attempts.step_row_id IS NOT NULL
		  AND a2.step_row_id = attempts.step_row_id
		  AND a2.superseded_by_pass_id IS NULL
		  AND a2.attempt_seq > attempts.attempt_seq
		  AND a2.status = 'ok'
		  AND COALESCE(a2.finish_reason, '') != 'length'
	)
	AND NOT EXISTS (
		SELECT 1 FROM steps s_cur
		WHERE s_cur.step_row_id = attempts.step_row_id
		  AND (
		    s_cur.superseded_by_pass_id IS NOT NULL
		    OR EXISTS (
		      SELECT 1 FROM steps s_win
		      WHERE s_win.run_id = s_cur.run_id
		        AND s_win.step_id = s_cur.step_id
		        AND s_win.superseded_by_pass_id IS NULL
		        AND s_win.status = 'success'
		        AND s_win.rowid > s_cur.rowid
		        AND (
		          s_cur.status != 'success'
		          OR s_cur.parent_step_row_id IS NULL
		          OR COALESCE(s_win.parent_step_row_id, '') != COALESCE(s_cur.parent_step_row_id, '')
		        )
		    )
		  )
	)
`;

export class ArtifactExistsError extends AqvenStateError {
	readonly runId: string;
	readonly artifactName: string;

	constructor(runId: string, name: string) {
		super(
			`Artifact "${name}" already exists for run ${runId} — artifacts are append-only. Write a differently named artifact, or start a new run.`,
			{ code: "artifact_exists" },
		);
		this.runId = runId;
		this.artifactName = name;
	}
}

/**
 * Sole writer to the platform DB (architecture principle 5). All writes are
 * inserts or lifecycle updates on rows created by this run — content is
 * never rewritten (append-only).
 */
export class Journal {
	/** Verdicts + golden sets (human-in-the-loop, append-only). */
	readonly golden: GoldenStore;
	private readonly mediaWriter?: MediaBlobWriter;

	constructor(
		private readonly client: Client,
		private readonly options: JournalOptions = {},
	) {
		this.golden = new GoldenStore(client);
		this.mediaWriter =
			options.mediaBlobWriter ??
			(options.blobsDir
				? createFsMediaBlobWriter(options.blobsDir)
				: undefined);
	}

	/** Offloads binary/base64 media on a clone when a media blob writer is configured;
	 *  never mutates the live value passed by the caller. */
	async offloadMedia<T>(value: T): Promise<T> {
		if (!this.mediaWriter || value === undefined || value === null) {
			return value;
		}
		return offloadMediaInValue(value, this.mediaWriter);
	}

	// ---------- definitions ----------

	async registerDefinition(definition: {
		hash: string;
		kind: DefinitionKind;
		id: string;
		version: string;
		content: unknown;
		graph?: unknown;
	}): Promise<void> {
		// Content-addressed: same hash = same probe source. content_json is a
		// deterministic projection (including UI contract summaries), so on
		// conflict we refresh it so enriched contract formats reach existing
		// probe revisions without changing probe_hash.
		await this.client.execute({
			sql: `INSERT INTO definitions (hash, kind, id, version, content_json, graph_json)
			      VALUES (?, ?, ?, ?, ?, ?)
			      ON CONFLICT(hash) DO UPDATE SET
			        content_json = excluded.content_json,
			        graph_json = excluded.graph_json`,
			args: [
				definition.hash,
				definition.kind,
				definition.id,
				definition.version,
				stableStringify(definition.content),
				definition.graph === undefined
					? null
					: stableStringify(definition.graph),
			],
		});
	}

	// ---------- runs ----------

	async startRun(input: StartRunInput): Promise<string> {
		const runId = randomUUID();
		const storedInput = await this.offloadMedia(input.input);
		await this.client.batch([
			{
				sql: `INSERT INTO runs (run_id, probe_hash, probe_id, kind, status, dataset_ref,
				        input_hash, matrix_id, pipeline_run_id, pipeline_id, item_key, item_label,
				        variant_json, model_requested, resolved_policy_json, git_sha)
				      VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [
					runId,
					input.probeHash,
					input.probeId,
					input.kind,
					input.datasetRef,
					contentHash(storedInput),
					input.matrixId ?? null,
					input.pipelineRunId ?? null,
					input.pipelineId ?? null,
					input.itemKey ?? null,
					input.itemLabel ?? null,
					input.variant ? stableStringify(input.variant) : null,
					input.modelRequested ?? null,
					stableStringify(input.resolvedPolicy),
					input.gitSha ?? null,
				],
			},
			{
				sql: "INSERT INTO run_inputs (run_id, input_json) VALUES (?, ?)",
				args: [runId, stableStringify(storedInput)],
			},
		]);
		await this.emit(runId, "run_started", {
			probeId: input.probeId,
			kind: input.kind,
			...(input.pipelineRunId
				? {
						pipelineRunId: input.pipelineRunId,
						pipelineId: input.pipelineId,
						itemKey: input.itemKey,
					}
				: {}),
		});
		return runId;
	}

	async setRunStatus(runId: string, status: RunStatus): Promise<void> {
		await this.client.execute({
			sql: "UPDATE runs SET status = ? WHERE run_id = ?",
			args: [status, runId],
		});
		await this.emit(runId, "run_status", { status });
	}

	async suspendRun(
		runId: string,
		suspension: Omit<RunSuspensionSnapshot, "suspendedAt"> & {
			suspendedAt?: string;
		},
		options: { stats?: unknown } = {},
	): Promise<RunSuspensionSnapshot> {
		const snapshot: RunSuspensionSnapshot = {
			...suspension,
			suspendedAt: suspension.suspendedAt ?? nowIso(),
		};
		await this.client.execute({
			sql: `UPDATE runs
			      SET status = 'suspended',
			          suspend_json = ?,
			          stats_json = COALESCE(?, stats_json),
			          error = NULL,
			          finished_at = NULL
			      WHERE run_id = ?`,
			args: [
				stableStringify(snapshot),
				options.stats ? stableStringify(options.stats) : null,
				runId,
			],
		});
		await this.emit(runId, "run_suspended", snapshot);
		return snapshot;
	}

	async markRunResumed(runId: string, resumeData?: unknown): Promise<void> {
		await this.client.execute({
			sql: `UPDATE runs
			      SET status = 'running',
			          suspend_json = NULL,
			          error = NULL,
			          finished_at = NULL
			      WHERE run_id = ?`,
			args: [runId],
		});
		await this.emit(runId, "run_resumed", {
			resumedAt: nowIso(),
			resumeData,
		});
	}

	async finishRun(
		runId: string,
		status: Exclude<RunStatus, "running" | "evaluating" | "suspended">,
		options: { stats?: unknown; error?: string } = {},
	): Promise<void> {
		await this.client.execute({
			sql: `UPDATE runs
			      SET status = ?, suspend_json = NULL, stats_json = ?, error = ?, finished_at = ?
			      WHERE run_id = ?`,
			args: [
				status,
				options.stats ? stableStringify(options.stats) : null,
				options.error ?? null,
				nowIso(),
				runId,
			],
		});
		await this.emit(runId, "run_finished", { status, error: options.error });
	}

	// ---------- pipeline campaigns & stage results ----------

	async startPipelineRun(input: StartPipelineRunInput): Promise<string> {
		const pipelineRunId = input.pipelineRunId ?? randomUUID();
		await this.client.execute({
			sql: `INSERT INTO pipeline_runs (
			        pipeline_run_id, pipeline_hash, pipeline_id, kind, status,
			        dataset_ref, mode, on_check_fail, concurrency, items_total,
			        batch_mode, parent_pipeline_run_id, git_sha
			      )
			      VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				pipelineRunId,
				input.pipelineHash,
				input.pipelineId,
				input.kind,
				input.datasetRef,
				input.mode,
				input.onCheckFail,
				input.concurrency,
				input.itemsTotal,
				input.batchMode ?? null,
				input.parentPipelineRunId ?? null,
				input.gitSha ?? null,
			],
		});
		return pipelineRunId;
	}

	async updatePipelineRunStatus(
		pipelineRunId: string,
		status: PipelineRunStatus,
		options: {
			stats?: unknown;
			error?: string | null;
			finished?: boolean;
		} = {},
	): Promise<void> {
		const isTerminal =
			options.finished ??
			(status === "done" || status === "error" || status === "aborted");
		await this.client.execute({
			sql: `UPDATE pipeline_runs
			      SET status = ?,
			          stats_json = COALESCE(?, stats_json),
			          error = ?,
			          finished_at = ?
			      WHERE pipeline_run_id = ?`,
			args: [
				status,
				options.stats === undefined ? null : stableStringify(options.stats),
				options.error ?? null,
				isTerminal ? nowIso() : null,
				pipelineRunId,
			],
		});
	}

	async startPipelineStage(input: StartPipelineStageInput): Promise<void> {
		await this.client.execute({
			sql: `INSERT INTO pipeline_stage_results (
			        pipeline_run_id, run_id, item_key, stage_id, node_kind,
			        probe_id, status, started_at, finished_at
			      )
			      VALUES (?, ?, ?, ?, ?, ?, 'running', ?, NULL)
			      ON CONFLICT(run_id, stage_id) DO UPDATE SET
			        status = 'running',
			        suspend_json = NULL,
			        error = NULL,
			        finished_at = NULL`,
			args: [
				input.pipelineRunId,
				input.runId,
				input.itemKey,
				input.stageId,
				input.nodeKind,
				input.probeId ?? null,
				nowIso(),
			],
		});
	}

	async finishPipelineStage(input: FinishPipelineStageInput): Promise<void> {
		const storedSummary =
			input.outputSummary === undefined
				? undefined
				: await this.offloadMedia(input.outputSummary);
		await this.client.execute({
			sql: `INSERT INTO pipeline_stage_results (
			        pipeline_run_id, run_id, item_key, stage_id, node_kind,
			        probe_id, status, checks_json, metrics_json, suspend_json,
			        output_summary_json, error, duration_ms, input_tokens,
			        output_tokens, cost_usd, started_at, finished_at
			      )
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			      ON CONFLICT(run_id, stage_id) DO UPDATE SET
			        status = excluded.status,
			        checks_json = COALESCE(excluded.checks_json, pipeline_stage_results.checks_json),
			        metrics_json = COALESCE(excluded.metrics_json, pipeline_stage_results.metrics_json),
			        suspend_json = excluded.suspend_json,
			        output_summary_json = COALESCE(excluded.output_summary_json, pipeline_stage_results.output_summary_json),
			        error = excluded.error,
			        duration_ms = COALESCE(excluded.duration_ms, pipeline_stage_results.duration_ms),
			        input_tokens = COALESCE(excluded.input_tokens, pipeline_stage_results.input_tokens),
			        output_tokens = COALESCE(excluded.output_tokens, pipeline_stage_results.output_tokens),
			        cost_usd = COALESCE(excluded.cost_usd, pipeline_stage_results.cost_usd),
			        finished_at = excluded.finished_at`,
			args: [
				input.pipelineRunId,
				input.runId,
				input.itemKey,
				input.stageId,
				input.nodeKind,
				input.probeId ?? null,
				input.status,
				input.checks === undefined ? null : stableStringify(input.checks),
				input.metrics === undefined ? null : stableStringify(input.metrics),
				input.suspend ? stableStringify(input.suspend) : null,
				storedSummary === undefined ? null : stableStringify(storedSummary),
				input.error ?? null,
				input.durationMs ?? null,
				input.inputTokens ?? null,
				input.outputTokens ?? null,
				input.costUsd ?? null,
				nowIso(),
				input.status === "suspended" ||
				input.status === "waiting_batch" ||
				input.status === "waiting_barrier"
					? null
					: nowIso(),
			],
		});
	}

	async findDoneSmokeRun(
		probeHash: string,
		datasetRef?: string,
	): Promise<string | null> {
		const result = await this.client.execute(
			datasetRef === undefined
				? {
						sql: `SELECT run_id FROM runs
						      WHERE probe_hash = ? AND kind = 'smoke' AND status = 'done'
						      ORDER BY started_at DESC LIMIT 1`,
						args: [probeHash],
					}
				: {
						sql: `SELECT run_id FROM runs
						      WHERE probe_hash = ? AND kind = 'smoke' AND status = 'done' AND dataset_ref = ?
						      ORDER BY started_at DESC LIMIT 1`,
						args: [probeHash, datasetRef],
					},
		);
		const row = result.rows[0];
		return row ? String(row.run_id) : null;
	}

	// ---------- steps ----------

	private async capStepPayload(
		runId: string,
		stepRowId: string,
		kind: "input" | "output",
		json: string,
	): Promise<string> {
		if (json.length <= STEP_PAYLOAD_CAP) return json;
		const file = await this.options.stepIoWriter?.({
			runId,
			stepRowId,
			kind,
			payloadJson: json,
		});
		const previewCap = file ? STEP_HEAD_PREVIEW_CAP : STEP_PAYLOAD_CAP;
		return JSON.stringify({
			truncated: true,
			sizeBytes: json.length,
			head: json.slice(0, previewCap),
			...(file ? { file } : {}),
		});
	}

	async startStep(step: {
		runId: string;
		stepId: string;
		stepType: string;
		name?: string;
		parentStepRowId?: string;
		stageId?: string;
		passId?: string;
		input?: unknown;
	}): Promise<string> {
		const stepRowId = randomUUID();
		const scope = currentScope();
		const resolvedStageId = step.stageId ?? scope?.pipelineStageId ?? null;
		const resolvedPassId = step.passId ?? scope?.passId ?? null;
		const storedStepInput =
			step.input === undefined
				? undefined
				: await this.offloadMedia(step.input);
		await this.client.execute({
			sql: `INSERT INTO steps (step_row_id, run_id, step_id, step_type, name, parent_step_row_id, stage_id, pass_id, status, input_json)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
			args: [
				stepRowId,
				step.runId,
				step.stepId,
				step.stepType,
				step.name ?? null,
				step.parentStepRowId ?? null,
				resolvedStageId,
				resolvedPassId,
				storedStepInput === undefined
					? null
					: await this.capStepPayload(
							step.runId,
							stepRowId,
							"input",
							stableStringify(storedStepInput),
						),
			],
		});
		await this.emit(step.runId, "step_started", { stepId: step.stepId });
		return stepRowId;
	}

	async stampStepLineage(
		stepRowId: string,
		lineage: { stageId?: string; passId?: string },
	): Promise<void> {
		await this.client.execute({
			sql: `UPDATE steps
			      SET stage_id = COALESCE(?, stage_id),
			          pass_id = COALESCE(?, pass_id)
			      WHERE step_row_id = ?`,
			args: [lineage.stageId ?? null, lineage.passId ?? null, stepRowId],
		});
	}

	async finishStep(
		stepRowId: string,
		status: Exclude<StepStatus, "running">,
		options: { output?: unknown; error?: string } = {},
	): Promise<void> {
		const stepRow = await this.client.execute({
			sql: "SELECT run_id FROM steps WHERE step_row_id = ?",
			args: [stepRowId],
		});
		if (stepRow.rows.length === 0) return;
		const runId = String(stepRow.rows[0]?.run_id ?? "");
		const storedStepOutput =
			options.output === undefined
				? undefined
				: await this.offloadMedia(options.output);
		const normalizedError =
			status === "error"
				? options.error?.trim() || "step failed"
				: (options.error ?? null);
		await this.client.execute({
			sql: `UPDATE steps SET status = ?, output_json = ?, error = ?, finished_at = ?
			      WHERE step_row_id = ?`,
			args: [
				status,
				storedStepOutput === undefined
					? null
					: await this.capStepPayload(
							runId,
							stepRowId,
							"output",
							stableStringify(storedStepOutput),
						),
				normalizedError,
				nowIso(),
				stepRowId,
			],
		});
	}

	async deleteStep(stepRowId: string): Promise<void> {
		await this.client.execute({
			sql: `DELETE FROM steps
			      WHERE step_row_id = ?
			        AND NOT EXISTS (
			          SELECT 1 FROM attempts a WHERE a.step_row_id = steps.step_row_id
			        )`,
			args: [stepRowId],
		});
	}

	// ---------- attempts ----------

	/**
	 * Written BEFORE the provider answers (from onPrepareModelMessages) —
	 * an attempt row must exist even if the process dies mid-request.
	 */
	async startAttempt(input: StartAttemptInput): Promise<string> {
		const attemptId = randomUUID();
		const scope = currentScope();
		const resolvedStageId = input.stageId ?? scope?.pipelineStageId ?? null;
		const resolvedPassId = input.passId ?? scope?.passId ?? null;
		const seq = await this.nextAttemptSeq(input.runId);
		const [storedInput, storedMessages] = await Promise.all([
			input.input === undefined
				? Promise.resolve(undefined)
				: this.offloadMedia(input.input),
			input.modelMessages === undefined
				? Promise.resolve(undefined)
				: this.offloadMedia(input.modelMessages),
		]);
		await this.client.execute({
			sql: `INSERT INTO attempts (attempt_id, run_id, step_row_id, stage_id, pass_id, stage, item_key, agent_name,
			        model_requested, attempt_seq, status, input_json, prompt, model_messages, started_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)`,
			args: [
				attemptId,
				input.runId,
				input.stepRowId ?? null,
				resolvedStageId,
				resolvedPassId,
				input.stage ?? null,
				input.itemKey ?? null,
				input.agentName ?? null,
				input.modelRequested ?? null,
				seq,
				storedInput === undefined ? null : stableStringify(storedInput),
				input.prompt ?? null,
				storedMessages === undefined ? null : stableStringify(storedMessages),
				nowIso(),
			],
		});
		return attemptId;
	}

	async deleteTransientAttempt(attemptId: string): Promise<void> {
		await this.client.execute({
			sql: "DELETE FROM attempts WHERE attempt_id = ?",
			args: [attemptId],
		});
	}

	async rebindHydratedAttempt(
		attemptId: string,
		target: { stepRowId?: string; stageId?: string; passId?: string },
	): Promise<void> {
		await this.client.execute({
			sql: `UPDATE attempts
			      SET step_row_id = COALESCE(?, step_row_id),
			          stage_id = COALESCE(?, stage_id),
			          pass_id = COALESCE(?, pass_id),
			          superseded_by_pass_id = NULL
			      WHERE attempt_id = ?`,
			args: [
				target.stepRowId ?? null,
				target.stageId ?? null,
				target.passId ?? null,
				attemptId,
			],
		});
	}

	/**
	 * Transition a stage across internal batch wave passes (`next_wave` or detached
	 * `waiting_batch` resumption): prune zero-attempt transient steps from earlier
	 * waves and mark any step rows still holding `'ok'` attempts as `wave:<activePassId>`
	 * until `rebindHydratedAttempt` moves those attempts onto `activePassId`.
	 */
	async supersedeWavePass(params: {
		runId: string;
		stageId: string;
		activePassId: string;
	}): Promise<void> {
		const waveMarker = `wave:${params.activePassId}`;
		await this.client.batch(
			[
				{
					sql: `DELETE FROM steps
					      WHERE run_id = ?
					        AND stage_id = ?
					        AND (pass_id IS NULL OR pass_id != ?)
					        AND (superseded_by_pass_id IS NULL OR superseded_by_pass_id LIKE 'wave:%')
					        AND NOT EXISTS (
					          SELECT 1 FROM attempts a WHERE a.step_row_id = steps.step_row_id
					        )`,
					args: [params.runId, params.stageId, params.activePassId],
				},
				{
					sql: `UPDATE steps
					      SET superseded_by_pass_id = ?
					      WHERE run_id = ?
					        AND stage_id = ?
					        AND (pass_id IS NULL OR pass_id != ?)
					        AND (superseded_by_pass_id IS NULL OR superseded_by_pass_id LIKE 'wave:%')`,
					args: [waveMarker, params.runId, params.stageId, params.activePassId],
				},
			],
			"write",
		);
	}

	/**
	 * Prune earlier wave `steps` rows whose `'ok'` attempts have now been re-bound
	 * onto the completed stage pass.
	 */
	async pruneCompletedWaveSteps(params: {
		runId: string;
		stageId: string;
	}): Promise<void> {
		await this.client.execute({
			sql: `DELETE FROM steps
			      WHERE run_id = ?
			        AND stage_id = ?
			        AND superseded_by_pass_id LIKE 'wave:%'
			        AND NOT EXISTS (
			          SELECT 1 FROM attempts a WHERE a.step_row_id = steps.step_row_id
			        )`,
			args: [params.runId, params.stageId],
		});
	}

	/**
	 * Atomically supersede prior `steps` and `attempts` belonging to evicted/retried
	 * pipeline stages so active evaluations (`check.attempts`, `runStats`, `run-finalizer`)
	 * only reflect the active execution while preserving full audit history.
	 */
	async supersedeStages(params: {
		runId: string;
		stageIds: readonly string[];
		replacedByPassId?: string;
		preserveCompletedAttempts?: boolean;
	}): Promise<void> {
		if (params.stageIds.length === 0) return;
		const marker = `retry:${params.replacedByPassId ?? randomUUID()}`;
		const ts = nowIso();
		const placeholders = params.stageIds.map(() => "?").join(", ");
		const attemptStatusFilter = params.preserveCompletedAttempts
			? " AND status != 'ok'"
			: "";
		await this.client.batch(
			[
				{
					sql: `DELETE FROM steps
					      WHERE run_id = ?
					        AND stage_id IN (${placeholders})
					        AND superseded_by_pass_id LIKE 'wave:%'
					        AND NOT EXISTS (
					          SELECT 1 FROM attempts a WHERE a.step_row_id = steps.step_row_id
					        )`,
					args: [params.runId, ...params.stageIds],
				},
				{
					sql: `UPDATE steps
					      SET status = CASE WHEN status = 'running' THEN 'error' ELSE status END,
					          error = CASE WHEN status = 'running' THEN COALESCE(error, 'superseded by stage retry') ELSE error END,
					          finished_at = COALESCE(finished_at, ?),
					          superseded_by_pass_id = COALESCE(superseded_by_pass_id, ?)
					      WHERE run_id = ?
					        AND stage_id IN (${placeholders})
					        AND superseded_by_pass_id IS NULL`,
					args: [ts, marker, params.runId, ...params.stageIds],
				},
				{
					sql: `UPDATE attempts
					      SET status = CASE WHEN status = 'running' THEN 'retried' ELSE status END,
					          error = CASE WHEN status = 'running' THEN COALESCE(error, 'superseded by stage retry') ELSE error END,
					          superseded_by_pass_id = ?
					      WHERE run_id = ?
					        AND stage_id IN (${placeholders})
					        AND superseded_by_pass_id IS NULL${attemptStatusFilter}`,
					args: [marker, params.runId, ...params.stageIds],
				},
			],
			"write",
		);
	}

	private async nextAttemptSeq(runId: string): Promise<number> {
		const result = await this.client.execute({
			sql: "SELECT COALESCE(MAX(attempt_seq), 0) + 1 AS seq FROM attempts WHERE run_id = ?",
			args: [runId],
		});
		return Number(result.rows[0]?.seq ?? 1);
	}

	async completeAttempt(
		attemptId: string,
		outcome: CompleteAttemptInput,
	): Promise<void> {
		await this.client.execute({
			sql: `UPDATE attempts SET status = 'ok', raw_output = ?, parsed_output = ?,
			        finish_reason = ?, usage_json = ?, model_observed = ?, provider_observed = ?,
			        duration_ms = CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER)
			      WHERE attempt_id = ?`,
			args: [
				outcome.rawOutput ?? null,
				outcome.parsedOutput === undefined
					? null
					: stableStringify(outcome.parsedOutput),
				outcome.finishReason ?? null,
				outcome.usage === undefined ? null : stableStringify(outcome.usage),
				outcome.modelObserved ?? null,
				outcome.providerObserved ?? null,
				nowIso(),
				attemptId,
			],
		});
	}

	async failAttempt(
		attemptId: string,
		status: "error" | "retried",
		error: string,
		errorDetailsJson?: string,
	): Promise<void> {
		await this.client.execute({
			sql: `UPDATE attempts SET status = ?, error = ?, error_details_json = COALESCE(?, error_details_json),
			        duration_ms = CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER)
			      WHERE attempt_id = ?`,
			args: [status, error, errorDetailsJson ?? null, nowIso(), attemptId],
		});
		if (status === "error") {
			const run = await this.client.execute({
				sql: "SELECT run_id, item_key, stage FROM attempts WHERE attempt_id = ?",
				args: [attemptId],
			});
			const row = run.rows[0];
			if (row) {
				await this.emit(String(row.run_id), "attempt_failed", {
					stage: row.stage,
					itemKey: row.item_key,
					error,
				});
			}
		}
	}

	// ---------- artifacts / metrics / checks ----------

	/** Append-only: writing the same artifact name twice in one run throws.
	 * result_hash is the contentHash of the stored json — a write-time
	 * invariant (owner @669/@676) so freshness reads never re-hash the blob. */
	async addArtifact(
		runId: string,
		name: string,
		value: unknown,
	): Promise<void> {
		const json = stableStringify(value);
		try {
			await this.client.execute({
				sql: "INSERT INTO artifacts (run_id, name, json, result_hash) VALUES (?, ?, ?, ?)",
				args: [runId, name, json, contentHash(json)],
			});
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes("UNIQUE constraint")
			) {
				throw new ArtifactExistsError(runId, name);
			}
			throw error;
		}
	}

	async getArtifact(runId: string, name: string): Promise<unknown> {
		const result = await this.client.execute({
			sql: "SELECT json FROM artifacts WHERE run_id = ? AND name = ?",
			args: [runId, name],
		});
		const row = result.rows[0];
		return row ? JSON.parse(String(row.json)) : undefined;
	}

	/**
	 * Compare a run's items against an approved golden set; writes the
	 * `golden-comparison` artifact and the `golden_match` metric.
	 */
	async runGoldenComparison(options: {
		runId: string;
		goldenRef: { goldenId?: string; name?: string; version?: number };
		actualItems: ComparableItem[];
		equals?: EqualityFn;
	}) {
		const golden = await this.golden.getGoldenSet(options.goldenRef);
		if (!golden) {
			const refStr = JSON.stringify(options.goldenRef);
			throw new GoldenSetNotFoundError(
				refStr,
				`Golden set not found: ${refStr}`,
			);
		}
		const goldenItems: ComparableItem[] = golden.items.map((item) => ({
			key: item.itemKey,
			payload: item.payload,
		}));
		const { rows, summary } = compareItems(
			goldenItems,
			options.actualItems,
			options.equals ?? exactEquality,
		);
		await this.addArtifact(options.runId, "golden-comparison", {
			golden: {
				goldenId: golden.goldenId,
				name: golden.name,
				version: golden.version,
			},
			summary,
			rows,
		});
		await this.setMetric(options.runId, "golden_match", {
			...summary,
			goldenId: golden.goldenId,
			goldenName: golden.name,
			goldenVersion: golden.version,
		});
		await this.emit(options.runId, "golden_comparison", summary);
		return summary;
	}

	async setMetric(runId: string, name: string, value: unknown): Promise<void> {
		await this.client.execute({
			sql: `INSERT INTO metrics (run_id, name, value_json) VALUES (?, ?, ?)
			      ON CONFLICT (run_id, name) DO UPDATE SET value_json = excluded.value_json`,
			args: [runId, name, stableStringify(value)],
		});
	}

	async addCheck(
		runId: string,
		name: string,
		status: "passed" | "failed" | "skipped",
		details?: unknown,
	): Promise<void> {
		await this.client.execute({
			sql: `INSERT INTO checks (check_id, run_id, name, status, details_json)
			      VALUES (?, ?, ?, ?, ?)`,
			args: [
				randomUUID(),
				runId,
				name,
				status,
				details === undefined ? null : stableStringify(details),
			],
		});
		await this.emit(runId, "check", { name, status });
	}

	async listChecks(
		runId: string,
	): Promise<Array<{ name: string; status: string }>> {
		const result = await this.client.execute({
			sql: "SELECT name, status FROM checks WHERE run_id = ? ORDER BY created_at",
			args: [runId],
		});
		return result.rows.map((row) => ({
			name: String(row.name),
			status: String(row.status),
		}));
	}

	// ---------- events ----------

	async emit(runId: string, type: string, payload: unknown): Promise<void> {
		await this.client.execute({
			sql: "INSERT INTO run_events (run_id, type, payload_json) VALUES (?, ?, ?)",
			args: [runId, type, stableStringify(payload)],
		});
	}

	// ---------- iteration notes (run conclusions) ----------

	async addNote(
		runId: string,
		kind: "auto" | "human",
		text: string,
	): Promise<string> {
		const noteId = randomUUID();
		await this.client.execute({
			sql: "INSERT INTO run_notes (note_id, run_id, kind, text) VALUES (?, ?, ?, ?)",
			args: [noteId, runId, kind, text],
		});
		return noteId;
	}

	async listNotes(
		runId: string,
	): Promise<Array<{ kind: string; text: string; createdAt: string }>> {
		const result = await this.client.execute({
			sql: "SELECT kind, text, created_at FROM run_notes WHERE run_id = ? ORDER BY created_at",
			args: [runId],
		});
		return result.rows.map((row) => ({
			kind: String(row.kind),
			text: String(row.text),
			createdAt: String(row.created_at),
		}));
	}

	/**
	 * Iteration delta: compares this run's metrics, check statuses AND the
	 * probe definition (revision diff) with the previous done run of the SAME
	 * probe (by id — probe_hash changes on every edit, the chain must survive
	 * versions) and records an auto note.
	 */
	async recordIterationDelta(
		runId: string,
		probeId: string,
		probeHash: string,
	): Promise<void> {
		const previous = await this.client.execute({
			sql: `SELECT run_id FROM runs
			      WHERE probe_id = ? AND pipeline_run_id IS NULL AND status = 'done' AND run_id != ?
			      ORDER BY started_at DESC LIMIT 1`,
			args: [probeId, runId],
		});
		const previousRunId = previous.rows[0]?.run_id;
		if (!previousRunId) {
			await this.addNote(
				runId,
				"auto",
				"first done run in this probe's iteration chain",
			);
			return;
		}
		const metricValues = async (id: string) => {
			const rows = (
				await this.client.execute({
					sql: "SELECT name, value_json FROM metrics WHERE run_id = ?",
					args: [id],
				})
			).rows;
			const values = new Map<string, number>();
			for (const row of rows) {
				try {
					flattenNumbers(
						JSON.parse(String(row.value_json)),
						String(row.name),
						values,
					);
				} catch {
					// malformed metric payload must not break the note
				}
			}
			return values;
		};
		const checkStatuses = async (id: string) => {
			const rows = (
				await this.client.execute({
					sql: "SELECT name, status FROM checks WHERE run_id = ?",
					args: [id],
				})
			).rows;
			return new Map(rows.map((row) => [String(row.name), String(row.status)]));
		};
		const [prevMetrics, currMetrics, prevChecks, currChecks] =
			await Promise.all([
				metricValues(String(previousRunId)),
				metricValues(runId),
				checkStatuses(String(previousRunId)),
				checkStatuses(runId),
			]);

		const changes: string[] = [];
		for (const [name, value] of currMetrics) {
			const before = prevMetrics.get(name);
			if (before === undefined) {
				changes.push(`${name}: —→${value}`);
			} else if (before !== value) {
				changes.push(`${name}: ${before}→${value}`);
			}
		}
		const flips: string[] = [];
		for (const [name, status] of currChecks) {
			const before = prevChecks.get(name);
			if (before !== undefined && before !== status) {
				flips.push(`${name}: ${before}→${status}`);
			}
		}
		const metricPart =
			changes.length > 0 ? changes.join(", ") : "no metric changes";
		const checkPart =
			flips.length > 0 ? `; checks flips: ${flips.join(", ")}` : "";

		// Revision diff: check whether the probe definition changed between
		// adjacent runs (hash/version/steps) so iteration notes explain why metrics moved.
		let defPart = "";
		const prevRunRow = (
			await this.client.execute({
				sql: "SELECT probe_hash FROM runs WHERE run_id = ?",
				args: [previousRunId],
			})
		).rows[0];
		const prevHash = prevRunRow?.probe_hash
			? String(prevRunRow.probe_hash)
			: null;
		if (prevHash && prevHash !== probeHash) {
			const [prevDef, currDef] = await Promise.all([
				this.client.execute({
					sql: "SELECT content_json FROM definitions WHERE hash = ?",
					args: [prevHash],
				}),
				this.client.execute({
					sql: "SELECT content_json FROM definitions WHERE hash = ?",
					args: [probeHash],
				}),
			]);
			const prevContent = prevDef.rows[0]
				? (JSON.parse(String(prevDef.rows[0].content_json)) as Record<
						string,
						unknown
					>)
				: {};
			const currContent = currDef.rows[0]
				? (JSON.parse(String(currDef.rows[0].content_json)) as Record<
						string,
						unknown
					>)
				: {};
			defPart = `; definition: ${diffDefinitions(prevContent, currContent)}`;
		}
		await this.addNote(
			runId,
			"auto",
			`vs ${String(previousRunId).slice(0, 8)}: ${metricPart}${checkPart}${defPart}`,
		);
	}

	/** Iteration chain of one probe for `aqven history`. */
	async getRunChain(
		probeId: string,
		limit = 20,
	): Promise<
		Array<{
			runId: string;
			kind: string;
			status: string;
			probeHash: string;
			modelRequested: string | null;
			startedAt: string;
		}>
	> {
		const result = await this.client.execute({
			sql: `SELECT run_id, kind, status, probe_hash, model_requested, started_at
			      FROM runs WHERE probe_id = ? AND pipeline_run_id IS NULL ORDER BY started_at DESC LIMIT ?`,
			args: [probeId, limit],
		});
		return result.rows.map((row) => ({
			runId: String(row.run_id),
			kind: String(row.kind),
			status: String(row.status),
			probeHash: String(row.probe_hash),
			modelRequested:
				row.model_requested === null ? null : String(row.model_requested),
			startedAt: String(row.started_at),
		}));
	}

	// ---------- owner acceptance (§8.5) ----------

	/** Append-only: every acceptance is a new record; the gate reads the
	 * latest one for the probe_hash + dataset. */
	async recordAcceptance(input: AcceptanceInput): Promise<AcceptanceRecord> {
		const acceptanceId = randomUUID();
		const acceptedAt = nowIso();
		await this.client.execute({
			sql: `INSERT INTO acceptance
			        (acceptance_id, probe_id, probe_hash, dataset_ref, smoke_run_id, reviewer, rationale, accepted_at)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				acceptanceId,
				input.probeId,
				input.probeHash,
				input.datasetRef,
				input.smokeRunId,
				input.reviewer,
				input.rationale,
				acceptedAt,
			],
		});
		return { acceptanceId, acceptedAt, ...input };
	}

	async latestAcceptance(
		probeId: string,
		probeHash: string,
		datasetRef: string,
	): Promise<AcceptanceRecord | null> {
		const result = await this.client.execute({
			sql: `SELECT acceptance_id, probe_id, probe_hash, dataset_ref, smoke_run_id,
			             reviewer, rationale, accepted_at
			      FROM acceptance
			      WHERE probe_id = ? AND probe_hash = ? AND dataset_ref = ?
			      ORDER BY accepted_at DESC, acceptance_id DESC LIMIT 1`,
			args: [probeId, probeHash, datasetRef],
		});
		const row = result.rows[0];
		if (!row) return null;
		return {
			acceptanceId: String(row.acceptance_id),
			probeId: String(row.probe_id),
			probeHash: String(row.probe_hash),
			datasetRef: String(row.dataset_ref),
			smokeRunId: String(row.smoke_run_id),
			reviewer: String(row.reviewer),
			rationale: String(row.rationale),
			acceptedAt: String(row.accepted_at),
		};
	}

	// ---------- aggregates ----------

	async runStats(runId: string): Promise<{
		attempts: {
			total: number;
			ok: number;
			retried: number;
			error: number;
			/** Degenerate generation hitting max_tokens (finish_reason = 'length') —
			 * runaway metric tracked per run. */
			runaway: number;
		};
		usage: { inputTokens: number; outputTokens: number; cost: number };
	}> {
		const attempts = await this.client.execute({
			sql: "SELECT status, COUNT(*) AS count FROM attempts WHERE run_id = ? AND superseded_by_pass_id IS NULL GROUP BY status",
			args: [runId],
		});
		const runawayRow = await this.client.execute({
			sql: `SELECT COUNT(*) AS n
			      FROM attempts
			      WHERE run_id = ?
			        AND superseded_by_pass_id IS NULL
			        AND ${UNRECOVERED_RUNAWAY_ATTEMPT_SQL}`,
			args: [runId],
		});
		const runaway = Number(runawayRow.rows[0]?.n ?? 0);
		const counts = { total: 0, ok: 0, retried: 0, error: 0, running: 0 };
		for (const row of attempts.rows) {
			const status = String(row.status) as keyof typeof counts;
			counts[status] = Number(row.count);
			counts.total += Number(row.count);
		}
		const usageRows = await this.client.execute({
			sql: "SELECT usage_json FROM attempts WHERE run_id = ? AND superseded_by_pass_id IS NULL AND usage_json IS NOT NULL",
			args: [runId],
		});
		let inputTokens = 0;
		let outputTokens = 0;
		let cost = 0;
		for (const row of usageRows.rows) {
			try {
				const usage = JSON.parse(String(row.usage_json)) as Record<
					string,
					unknown
				>;
				if (typeof usage.inputTokens === "number")
					inputTokens += usage.inputTokens;
				if (typeof usage.outputTokens === "number")
					outputTokens += usage.outputTokens;
				// Cost writer fix (owner §8.9, data-reconciliation §1.2): the
				// per-attempt provider cost lives in usage_json.raw.cost — the
				// run summary is its Σ, never a hardcoded 0.
				const raw = usage.raw as { cost?: unknown } | undefined;
				if (raw && typeof raw.cost === "number") cost += raw.cost;
			} catch {
				// malformed usage snapshot must not break the run summary
			}
		}
		return {
			attempts: {
				total: counts.total,
				ok: counts.ok,
				retried: counts.retried,
				error: counts.error,
				runaway,
			},
			usage: { inputTokens, outputTokens, cost },
		};
	}

	async countAttempts(runId: string, status: AttemptStatus): Promise<number> {
		const result = await this.client.execute({
			sql: "SELECT COUNT(*) AS count FROM attempts WHERE run_id = ? AND status = ? AND superseded_by_pass_id IS NULL",
			args: [runId, status],
		});
		return Number(result.rows[0]?.count ?? 0);
	}

	async countRetries(runId: string): Promise<number> {
		const [retriedAttempts, retryEvents] = await Promise.all([
			this.countAttempts(runId, "retried"),
			this.client.execute({
				sql: `SELECT COUNT(*) AS count
				      FROM run_events e
				      WHERE e.run_id = ? AND e.type = 'llm_retry'
				        AND (
				          json_extract(e.payload_json, '$.stepRowId') IS NULL
				          OR EXISTS (
				            SELECT 1 FROM steps s
				            WHERE s.step_row_id = json_extract(e.payload_json, '$.stepRowId')
				              AND s.superseded_by_pass_id IS NULL
				          )
				        )`,
				args: [runId],
			}),
		]);
		return retriedAttempts + Number(retryEvents.rows[0]?.count ?? 0);
	}

	async close(): Promise<void> {
		this.client.close();
	}
}
