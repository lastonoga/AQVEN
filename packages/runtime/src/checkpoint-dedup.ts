/**
 * Checkpoint dedup for the VoltAgent workflow-state storage adapter.
 *
 * VoltAgent 2.11.1 with checkpointInterval:1 rewrites the WHOLE
 * voltagent_memory_workflow_states row after every step: events carry each
 * step's input/output, and metadata.__voltagent_restart_checkpoint repeats
 * them again in stepData + completedStepsData + stepExecutionState. The
 * journal already persists the same I/O (steps.input_json/output_json with
 * external files above the 256 KB cap, run_inputs.input_json). The rewrite
 * is O(N²) bytes and holds the SQLite write-lock for seconds (owner @96).
 *
 * PlatformMemoryAdapter stores a compact row instead: every large payload
 * slot becomes a token referencing already-durable data —
 *   { $cp:2, t:"j", k:"si"|"so"|"ri", r:<step_row_id|run_id>, h:<sha256> }
 *       → journal steps/run_inputs (external step-io files followed);
 *   { $cp:2, t:"s", h:<sha256> }
 *       → voltagent_checkpoint_payloads, a runtime-owned content-addressed
 *         store written ONCE per unique payload that the journal does not
 *         hold (e.g. foreach aggregate outputs, raw non-journaled steps).
 * Small values stay inline. Reads reconstruct the exact legacy state shape
 * (journal + store + inline delta); every resolved payload is hash-verified,
 * so a lost or swapped reference fails loudly instead of corrupting resume.
 * Rows without the format marker are legacy full-format and pass through
 * unchanged (backward compat; settled runs keep their old rows until prune).
 *
 * Reference invariant: tokenized snapshot payloads (stepData/event I/O) are
 * the immutable completion snapshots VoltAgent keeps in
 * executionContext.stepData / collectedEvents — core never mutates a
 * completed step's recorded input/output. Hashes of those are cached by
 * object identity across checkpoints; mutable-risk slots (workflowState,
 * stepExecutionState, context) are re-serialized every pass, and references
 * repeated within one pass reuse the first token.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { stableStringify } from "@aqven/core";
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";

export const CHECKPOINT_PAYLOADS_TABLE = "voltagent_checkpoint_payloads";
export const RESTART_CHECKPOINT_KEY = "__voltagent_restart_checkpoint";
const FORMAT_KEY = "__aqven_checkpoint_format";
/** Payloads at or below this serialized size stay inline in the row. */
const INLINE_MAX = 4096;
/** Bound the cross-read payload cache by approximated heap bytes (32 MB). */
const RESOLVE_CACHE_BYTES = 32 * 1024 * 1024;
/** Hard deterministic ceiling on durable `workflowState` and `suspendData` JSON size (512 KB). */
export const MAX_WORKFLOW_STATE_BYTES = 512 * 1024;
const INLINE_DATA_URI_RE =
	/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{4096,}/i;

function findInlineMediaInState(
	value: unknown,
	currentPath: string,
	seen: Set<unknown>,
): string | null {
	if (typeof value === "string") {
		if (value.length >= 4120 && INLINE_DATA_URI_RE.test(value)) {
			return currentPath;
		}
		return null;
	}
	if (value === null || typeof value !== "object") return null;
	if (isToken(value)) return null;
	if (seen.has(value)) return null;
	seen.add(value);
	if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
		return currentPath;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			const hit = findInlineMediaInState(
				value[i],
				`${currentPath}[${i}]`,
				seen,
			);
			if (hit) return hit;
		}
		return null;
	}
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		const hit = findInlineMediaInState(
			v,
			currentPath ? `${currentPath}.${k}` : k,
			seen,
		);
		if (hit) return hit;
	}
	return null;
}

export function assertBoundedWorkflowState(
	executionId: string,
	state: WorkflowStateEntry,
): void {
	if (state.workflowState !== undefined && state.workflowState !== null) {
		const inlineHit = findInlineMediaInState(
			state.workflowState,
			"workflowState",
			new Set(),
		);
		if (inlineHit) {
			throw new Error(
				`WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN: execution "${executionId}" attempted to store inline binary/base64 media at "${inlineHit}". Store media on disk/blobs and pass lightweight file/blob references instead.`,
			);
		}
		if (!isToken(state.workflowState)) {
			const serializedBytes = Buffer.byteLength(
				JSON.stringify(state.workflowState),
				"utf8",
			);
			if (serializedBytes > MAX_WORKFLOW_STATE_BYTES) {
				throw new Error(
					`WORKFLOW_STATE_BLOAT_FORBIDDEN: execution "${executionId}" workflowState serialized to ${serializedBytes} bytes (limit ${MAX_WORKFLOW_STATE_BYTES} bytes). Keep large stage outputs in journal steps/files, never inside workflowState.`,
				);
			}
		}
	}
	const suspendData = isRecord(state.suspension)
		? state.suspension.suspendData
		: undefined;
	if (suspendData !== undefined && suspendData !== null) {
		const inlineHit = findInlineMediaInState(
			suspendData,
			"suspension.suspendData",
			new Set(),
		);
		if (inlineHit) {
			throw new Error(
				`WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN: execution "${executionId}" attempted to store inline binary/base64 media at "${inlineHit}".`,
			);
		}
		if (!isToken(suspendData)) {
			const serializedBytes = Buffer.byteLength(
				JSON.stringify(suspendData),
				"utf8",
			);
			if (serializedBytes > MAX_WORKFLOW_STATE_BYTES) {
				throw new Error(
					`WORKFLOW_STATE_BLOAT_FORBIDDEN: execution "${executionId}" suspension.suspendData serialized to ${serializedBytes} bytes (limit ${MAX_WORKFLOW_STATE_BYTES} bytes).`,
				);
			}
		}
	}
}

type RecordValue = Record<string, unknown>;

interface JournalToken {
	$cp: 2;
	t: "j";
	k: "si" | "so" | "ri";
	r: string;
	h: string;
}
interface StoreToken {
	$cp: 2;
	t: "s";
	h: string;
}
type Token = JournalToken | StoreToken;

function isRecord(value: unknown): value is RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isToken(value: unknown): value is Token {
	return (
		isRecord(value) &&
		value.$cp === 2 &&
		typeof value.h === "string" &&
		(value.t === "s" ||
			(value.t === "j" &&
				typeof value.r === "string" &&
				(value.k === "si" || value.k === "so" || value.k === "ri")))
	);
}

function sha256(text: string | Buffer): string {
	return createHash("sha256").update(text).digest("hex");
}

interface StepRef {
	rowId: string;
	si: string | null;
	so: string | null;
}

interface RunIndex {
	probeId?: string;
	runInputHash?: string | null;
	steps: Map<string, StepRef>;
	fileHashes: Map<string, string>;
}

interface SlotHint {
	kind: "si" | "so" | "ri";
	stepId?: string;
}

/**
 * Journal payload hashes are taken over the STORED canonical text
 * (stableStringify), so they equal sha256(stableStringify(value)) for any
 * deep-equal value without parsing. Truncated markers hash the external
 * file bytes, which are the same canonical text.
 */
function isTruncatedMarker(parsed: unknown): parsed is { file: string } {
	return (
		isRecord(parsed) &&
		parsed.truncated === true &&
		typeof parsed.file === "string"
	);
}

export interface PlatformMemoryAdapterOptions {
	url: string;
	tablePrefix?: string;
	/** Runtime journal client (steps/run_inputs/runs reads). */
	journalClient: Client;
}

export class PlatformMemoryAdapter extends LibSQLMemoryAdapter {
	private readonly journal: Client;
	private readonly dbDir: string | null;
	private payloadsReady = false;
	private readonly runs = new Map<string, RunIndex>();
	private readonly hashCache = new WeakMap<
		object,
		{ hash: string; inlineJson?: string }
	>();
	private readonly resolveCache = new Map<
		string,
		{ value: unknown; bytes: number }
	>();
	private resolveCacheBytes = 0;
	private readonly resolveInFlight = new Map<string, Promise<unknown>>();

	constructor(options: PlatformMemoryAdapterOptions) {
		super({ url: options.url, tablePrefix: options.tablePrefix });
		this.journal = options.journalClient;
		this.dbDir = options.url.startsWith("file:")
			? path.dirname(options.url.slice("file:".length))
			: null;
	}

	protected override async initialize(): Promise<void> {
		await super.initialize();
		if (this.payloadsReady) return;
		await this.client.execute(`
			CREATE TABLE IF NOT EXISTS ${CHECKPOINT_PAYLOADS_TABLE} (
				hash TEXT PRIMARY KEY,
				payload TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
			)`);
		this.payloadsReady = true;
	}

	private skipBudgetAssertionDepth = 0;

	override async setWorkflowState(
		executionId: string,
		state: WorkflowStateEntry,
	): Promise<void> {
		if (this.skipBudgetAssertionDepth === 0) {
			assertBoundedWorkflowState(executionId, state);
		}
		await this.initialize();
		const pending = new Map<string, string>();
		const compacted = await this.compactState(executionId, state, pending);
		if (pending.size > 0) {
			// Content-addressed: one INSERT per unique payload, ever. Must be
			// durable BEFORE the referencing row so readers can always resolve.
			await this.client.batch(
				[...pending].map(([hash, json]) => ({
					sql: `INSERT OR IGNORE INTO ${CHECKPOINT_PAYLOADS_TABLE} (hash, payload) VALUES (?, ?)`,
					args: [hash, json],
				})),
				"write",
			);
		}
		await super.setWorkflowState(executionId, compacted);
	}

	override async getWorkflowState(
		executionId: string,
	): Promise<WorkflowStateEntry | null> {
		const state = await super.getWorkflowState(executionId);
		if (!state || !isCompact(state)) return state;
		return this.resolveState(executionId, state);
	}

	override async updateWorkflowState(
		executionId: string,
		updates: Partial<WorkflowStateEntry>,
	): Promise<void> {
		// Merge on the COMPACT row: core's checkpoint updates replace whole
		// fields (events/metadata/output), so tokens pass through untouched
		// and no payload is re-read or re-hashed on the per-step write path.
		const existing = await super.getWorkflowState(executionId);
		if (!existing) {
			throw new Error(`Workflow state ${executionId} not found`);
		}
		const merged = {
			...existing,
			...updates,
			updatedAt: new Date(),
		} as WorkflowStateEntry;
		await this.setWorkflowState(executionId, merged);
	}

	override async queryWorkflowRuns(
		query: Parameters<LibSQLMemoryAdapter["queryWorkflowRuns"]>[0],
	): Promise<WorkflowStateEntry[]> {
		const states = await super.queryWorkflowRuns(query);
		return Promise.all(
			states.map((state) =>
				isCompact(state) ? this.resolveState(state.id, state) : state,
			),
		);
	}

	override async getSuspendedWorkflowStates(
		workflowId: string,
	): Promise<WorkflowStateEntry[]> {
		const states = await super.getSuspendedWorkflowStates(workflowId);
		return Promise.all(
			states.map((state) =>
				isCompact(state) ? this.resolveState(state.id, state) : state,
			),
		);
	}

	/** Lightweight execution status lookup without hydrating compact step tokens. */
	async getExecutionStatus(
		executionId: string,
		options?: { requireInput?: boolean },
	): Promise<string | null> {
		await this.initialize();
		const workflowStatesTable = `${this.tablePrefix}_workflow_states`;
		const result = await this.client.execute({
			sql: `SELECT status, input IS NOT NULL AS has_input FROM ${workflowStatesTable} WHERE id = ?`,
			args: [executionId],
		});
		const row = result.rows[0];
		if (!row) return null;
		if (options?.requireInput && !Number(row.has_input)) return null;
		return row.status === null || row.status === undefined
			? null
			: String(row.status);
	}

	/** Release per-execution step/input hash caches once an execution settles. */
	releaseExecution(executionId: string): void {
		this.runs.delete(executionId);
		if (this.runs.size === 0 && this.stringHashes.size > 0) {
			this.stringHashes.clear();
			this.stringHashBytes = 0;
		}
	}

	/**
	 * Shrink an existing oversized `voltagent_memory_workflow_states` row in place
	 * (e.g. legacy uncompacted `suspension` / `events` payloads) so subsequent
	 * parallel resumes never hydrate multiple multi-hundred-MB rows at once.
	 */
	async compactExecutionStateIfOversized(
		executionId: string,
		thresholdBytes = 262_144,
	): Promise<boolean> {
		await this.initialize();
		const workflowStatesTable = `${this.tablePrefix}_workflow_states`;
		const sizeRes = await this.client.execute({
			sql: `SELECT
			        COALESCE(LENGTH(CAST(input AS BLOB)), 0) +
			        COALESCE(LENGTH(CAST(workflow_state AS BLOB)), 0) +
			        COALESCE(LENGTH(CAST(suspension AS BLOB)), 0) +
			        COALESCE(LENGTH(CAST(events AS BLOB)), 0) +
			        COALESCE(LENGTH(CAST(output AS BLOB)), 0) +
			        COALESCE(LENGTH(CAST(metadata AS BLOB)), 0) AS total_bytes
			      FROM ${workflowStatesTable}
			      WHERE id = ?`,
			args: [executionId],
		});
		const totalBytes = Number(sizeRes.rows[0]?.total_bytes ?? 0);
		if (totalBytes <= thresholdBytes) {
			return false;
		}
		const hydrated = await this.getWorkflowState(executionId);
		if (!hydrated) {
			return false;
		}
		this.skipBudgetAssertionDepth += 1;
		try {
			await this.setWorkflowState(executionId, hydrated);
		} finally {
			this.skipBudgetAssertionDepth -= 1;
		}
		this.releaseExecution(executionId);
		return true;
	}

	override async close(): Promise<void> {
		this.runs.clear();
		this.stringHashes.clear();
		this.stringHashBytes = 0;
		this.resolveCache.clear();
		this.resolveCacheBytes = 0;
		this.resolveInFlight.clear();
		await super.close();
	}

	// ---------- compaction ----------

	private runIndex(runId: string): RunIndex {
		let index = this.runs.get(runId);
		if (!index) {
			index = { steps: new Map(), fileHashes: new Map() };
			this.runs.set(runId, index);
		}
		return index;
	}

	private async probeIdOf(runId: string): Promise<string> {
		const index = this.runIndex(runId);
		if (index.probeId === undefined) {
			const row = await this.journal.execute({
				sql: "SELECT probe_id FROM runs WHERE run_id = ?",
				args: [runId],
			});
			index.probeId = String(row.rows[0]?.probe_id ?? "_unknown");
		}
		return index.probeId;
	}

	/** External step-io body: DB-relative runs dir first (the writer resolves
	 * .aqven against ITS cwd — the DB location is the cwd-independent anchor),
	 * then cwd probe-relative, then cwd (pitfall
	 * journal-steps--external-io-relative-path). */
	private async stepIoText(
		runId: string,
		file: string,
	): Promise<string | null> {
		const probeId = await this.probeIdOf(runId);
		const candidates = path.isAbsolute(file)
			? [file]
			: [
					...(this.dbDir ? [path.join(this.dbDir, "runs", probeId, file)] : []),
					path.resolve(".aqven", "runs", probeId, file),
					path.resolve(file),
				];
		for (const candidate of candidates) {
			try {
				return await readFile(candidate, "utf8");
			} catch {
				// try next candidate
			}
		}
		return null;
	}

	private async columnHash(
		runId: string,
		text: unknown,
	): Promise<string | null> {
		if (text === null || text === undefined) return null;
		const raw = String(text);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return sha256(raw);
		}
		if (isTruncatedMarker(parsed)) {
			const index = this.runIndex(runId);
			const cached = index.fileHashes.get(parsed.file);
			if (cached !== undefined) return cached;
			const body = await this.stepIoText(runId, parsed.file);
			if (body === null) return null;
			const hash = sha256(body);
			index.fileHashes.set(parsed.file, hash);
			return hash;
		}
		return sha256(raw);
	}

	private async stepRef(
		runId: string,
		stepId: string,
		force: boolean,
	): Promise<StepRef | null> {
		const index = this.runIndex(runId);
		if (!force) {
			const cached = index.steps.get(stepId);
			if (cached) return cached;
		}
		const row = await this.journal.execute({
			sql: `SELECT step_row_id, input_json, output_json FROM steps
			      WHERE run_id = ? AND step_id = ? ORDER BY rowid DESC LIMIT 1`,
			args: [runId, stepId],
		});
		const found = row.rows[0];
		if (!found) {
			index.steps.delete(stepId);
			return null;
		}
		const ref: StepRef = {
			rowId: String(found.step_row_id),
			si: await this.columnHash(runId, found.input_json),
			so: await this.columnHash(runId, found.output_json),
		};
		index.steps.set(stepId, ref);
		return ref;
	}

	private async runInputHash(runId: string): Promise<string | null> {
		const index = this.runIndex(runId);
		if (index.runInputHash === undefined) {
			const row = await this.journal.execute({
				sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
				args: [runId],
			});
			index.runInputHash = await this.columnHash(
				runId,
				row.rows[0]?.input_json,
			);
		}
		return index.runInputHash;
	}

	private cachedHash(value: object): {
		hash: string;
		inlineJson?: string;
		serialized?: string;
	} {
		const cached = this.hashCache.get(value);
		if (cached) return cached;
		const json = stableStringify(value);
		const hash = sha256(json);
		const entry =
			json.length <= INLINE_MAX ? { hash, inlineJson: json } : { hash };
		this.hashCache.set(value, entry);
		return { ...entry, serialized: json };
	}

	private readonly stringHashes = new Map<string, string>();
	private stringHashBytes = 0;

	private cachedStringHash(value: string): {
		hash: string;
		serialized?: string;
	} {
		const cached = this.stringHashes.get(value);
		if (cached !== undefined) return { hash: cached };
		const json = stableStringify(value);
		const hash = sha256(json);
		this.stringHashes.set(value, hash);
		this.stringHashBytes += value.length;
		while (this.stringHashBytes > RESOLVE_CACHE_BYTES) {
			const oldest = this.stringHashes.keys().next().value;
			if (oldest === undefined) break;
			this.stringHashes.delete(oldest);
			this.stringHashBytes -= oldest.length;
		}
		return { hash, serialized: json };
	}

	private cacheResolved(hash: string, value: unknown, bytes: number): void {
		if (this.resolveCache.has(hash)) return;
		this.resolveCache.set(hash, { value, bytes });
		this.resolveCacheBytes += bytes;
		while (this.resolveCacheBytes > RESOLVE_CACHE_BYTES) {
			const oldest = this.resolveCache.keys().next().value;
			if (oldest === undefined) break;
			const entry = this.resolveCache.get(oldest);
			this.resolveCache.delete(oldest);
			this.resolveCacheBytes -= entry?.bytes ?? 0;
		}
	}

	private async compactState(
		executionId: string,
		state: WorkflowStateEntry,
		pending: Map<string, string>,
	): Promise<WorkflowStateEntry> {
		// Within one pass, the same object reference always yields the same
		// compacted value (stepExecutionState === last step output, events
		// reuse stepData references, completedStepsData reuse outputs).
		const pass = new Map<object, unknown>();
		const slot = async (
			value: unknown,
			hint: SlotHint | undefined,
			snapshot: boolean,
		): Promise<unknown> => {
			if (value === null || value === undefined) return value;
			if (isToken(value)) return value;
			if (typeof value === "string") {
				if (value.length <= INLINE_MAX) return value;
				const { hash, serialized } = this.cachedStringHash(value);
				const result = await this.referenceFor(
					executionId,
					serialized,
					() => stableStringify(value),
					hash,
					hint,
					pending,
				);
				return result;
			}
			if (typeof value !== "object") {
				return value;
			}
			const seen = pass.get(value);
			if (seen !== undefined) return seen;
			let hash: string;
			let isInline: boolean;
			let serialized: string | undefined;
			if (snapshot) {
				const entry = this.cachedHash(value);
				hash = entry.hash;
				isInline = entry.inlineJson !== undefined;
				serialized = entry.serialized;
			} else {
				const text = stableStringify(value);
				hash = sha256(text);
				isInline = text.length <= INLINE_MAX;
				serialized = text;
			}
			let result: unknown;
			if (isInline) {
				result = value;
			} else {
				result = await this.referenceFor(
					executionId,
					serialized,
					() => stableStringify(value),
					hash,
					hint,
					pending,
				);
			}
			pass.set(value, result);
			return result;
		};

		const compactWorkflowStateValue = async (
			wfState: unknown,
		): Promise<unknown> => {
			if (wfState === null || wfState === undefined || isToken(wfState)) {
				return wfState;
			}
			if (!isRecord(wfState)) {
				return slot(wfState, undefined, false);
			}
			const out: RecordValue = {};
			for (const [key, val] of Object.entries(wfState)) {
				if (key === "completedStages" && isRecord(val)) {
					const compactCompleted: RecordValue = {};
					for (const [stageId, entry] of Object.entries(val)) {
						if (isRecord(entry)) {
							const cEntry = { ...entry };
							if ("output" in entry) {
								cEntry.output = await slot(
									entry.output,
									{ kind: "so", stepId: stageId },
									true,
								);
							}
							compactCompleted[stageId] = cEntry;
						} else {
							compactCompleted[stageId] = await slot(entry, undefined, false);
						}
					}
					out[key] = compactCompleted;
				} else if (key === "pendingCheckFailures" && isRecord(val)) {
					const compactPending: RecordValue = {};
					for (const [stageId, entry] of Object.entries(val)) {
						if (isRecord(entry)) {
							const cEntry = { ...entry };
							if ("stageOutput" in entry) {
								cEntry.stageOutput = await slot(
									entry.stageOutput,
									{ kind: "so", stepId: stageId },
									false,
								);
							}
							compactPending[stageId] = cEntry;
						} else {
							compactPending[stageId] = await slot(entry, undefined, false);
						}
					}
					out[key] = compactPending;
				} else {
					out[key] = await slot(val, undefined, false);
				}
			}
			return out;
		};

		const compactCheckpointRecord = async (
			checkpoint: RecordValue,
		): Promise<RecordValue> => {
			const stepData = isRecord(checkpoint.stepData)
				? checkpoint.stepData
				: undefined;
			const compactStepData: RecordValue | undefined = stepData
				? {}
				: undefined;
			if (stepData && compactStepData) {
				for (const [stepId, entry] of Object.entries(stepData)) {
					if (!isRecord(entry)) {
						compactStepData[stepId] = entry;
						continue;
					}
					const compacted = { ...entry };
					if ("input" in entry) {
						compacted.input = await slot(
							entry.input,
							{ kind: "si", stepId },
							true,
						);
					}
					if ("output" in entry) {
						compacted.output = await slot(
							entry.output,
							{ kind: "so", stepId },
							true,
						);
					}
					compactStepData[stepId] = compacted;
				}
			}
			const completed = checkpoint.completedStepsData;
			const compactCheckpoint = { ...checkpoint };
			if ("stepExecutionState" in checkpoint) {
				compactCheckpoint.stepExecutionState = await slot(
					checkpoint.stepExecutionState,
					undefined,
					false,
				);
			}
			if ("workflowState" in checkpoint) {
				compactCheckpoint.workflowState = await compactWorkflowStateValue(
					checkpoint.workflowState,
				);
			}
			if (compactStepData) compactCheckpoint.stepData = compactStepData;
			if (Array.isArray(completed)) {
				compactCheckpoint.completedStepsData = await Promise.all(
					completed.map(async (entry) => {
						if (!isRecord(entry) || !("output" in entry)) return entry;
						return {
							...entry,
							output: await slot(
								entry.output,
								typeof entry.stepId === "string"
									? { kind: "so", stepId: entry.stepId }
									: undefined,
								true,
							),
						};
					}),
				);
			}
			return compactCheckpoint;
		};

		const compactSuspensionValue = async (
			suspension: unknown,
		): Promise<unknown> => {
			if (
				suspension === null ||
				suspension === undefined ||
				isToken(suspension)
			) {
				return suspension;
			}
			if (!isRecord(suspension)) {
				return slot(suspension, undefined, false);
			}
			const out = { ...suspension };
			if ("checkpoint" in suspension) {
				const cp = suspension.checkpoint;
				out.checkpoint = isToken(cp)
					? cp
					: isRecord(cp)
						? await compactCheckpointRecord(cp)
						: await slot(cp, undefined, false);
			}
			if ("suspendData" in suspension) {
				out.suspendData = await slot(suspension.suspendData, undefined, false);
			}
			return out;
		};

		const compactEvent = async (event: unknown): Promise<unknown> => {
			if (!isRecord(event)) return event;
			const stepId =
				typeof event.name === "string"
					? event.name
					: typeof event.from === "string"
						? event.from
						: undefined;
			const out = { ...event };
			// Preserve key presence: JSON.stringify drops undefined values, so
			// adding an absent key would diverge from the legacy parsed shape.
			if ("input" in event) {
				out.input = await slot(
					event.input,
					stepId ? { kind: "si", stepId } : undefined,
					true,
				);
			}
			if ("output" in event) {
				out.output = await slot(
					event.output,
					stepId ? { kind: "so", stepId } : undefined,
					true,
				);
			}
			if (
				isRecord(event.metadata) &&
				("suspension" in event.metadata || "suspendData" in event.metadata)
			) {
				const meta = { ...event.metadata };
				if ("suspendData" in event.metadata) {
					meta.suspendData = await slot(
						event.metadata.suspendData,
						undefined,
						false,
					);
				}
				if ("suspension" in event.metadata) {
					if (
						isRecord(event.metadata.suspension) &&
						"checkpoint" in event.metadata.suspension
					) {
						const {
							checkpoint: _droppedHistoricalCheckpoint,
							...slimEventSuspension
						} = event.metadata.suspension;
						meta.suspension = await compactSuspensionValue(slimEventSuspension);
					} else {
						meta.suspension = await compactSuspensionValue(
							event.metadata.suspension,
						);
					}
				}
				out.metadata = meta;
			}
			return out;
		};

		const metadata = isRecord(state.metadata) ? { ...state.metadata } : {};
		const checkpoint = metadata[RESTART_CHECKPOINT_KEY];
		if (isRecord(checkpoint)) {
			metadata[RESTART_CHECKPOINT_KEY] =
				await compactCheckpointRecord(checkpoint);
		}
		const hadMetadata = state.metadata !== undefined && state.metadata !== null;
		metadata[FORMAT_KEY] = { v: 2, m: hadMetadata ? 1 : 0 };

		const { suspension: _rawSuspension, ...stateWithoutSuspension } = state;
		return {
			...stateWithoutSuspension,
			input: await slot(state.input, { kind: "ri" }, false),
			output: await slot(state.output, undefined, false),
			workflowState: isRecord(state.workflowState)
				? ((await compactWorkflowStateValue(state.workflowState)) as Record<
						string,
						unknown
					>)
				: state.workflowState,
			...(state.suspension !== undefined && state.status === "suspended"
				? {
						suspension: (await compactSuspensionValue(
							state.suspension,
						)) as WorkflowStateEntry["suspension"],
					}
				: {}),
			events: Array.isArray(state.events)
				? ((await Promise.all(
						state.events.map(compactEvent),
					)) as typeof state.events)
				: state.events,
			metadata: metadata as typeof state.metadata,
		};
	}

	private async referenceFor(
		runId: string,
		serialized: string | undefined,
		serialize: () => string,
		hash: string,
		hint: SlotHint | undefined,
		pending: Map<string, string>,
	): Promise<Token> {
		if (hint?.kind === "ri") {
			if ((await this.runInputHash(runId)) === hash) {
				return { $cp: 2, t: "j", k: "ri", r: runId, h: hash };
			}
		} else if (hint && hint.stepId !== undefined) {
			let ref = await this.stepRef(runId, hint.stepId, false);
			if (ref && ref[hint.kind] !== hash) {
				// A newer row may exist (restart recomputation) — refresh once.
				ref = await this.stepRef(runId, hint.stepId, true);
			}
			if (ref && ref[hint.kind] === hash) {
				return { $cp: 2, t: "j", k: hint.kind, r: ref.rowId, h: hash };
			}
		}
		if (!pending.has(hash)) {
			if (serialized !== undefined) {
				pending.set(hash, serialized);
			} else {
				const existing = await this.client.execute({
					sql: `SELECT 1 AS present FROM ${CHECKPOINT_PAYLOADS_TABLE} WHERE hash = ? LIMIT 1`,
					args: [hash],
				});
				if (existing.rows.length === 0) {
					pending.set(hash, serialize());
				}
			}
		}
		return { $cp: 2, t: "s", h: hash };
	}

	// ---------- resolution ----------

	private async resolveToken(
		executionId: string,
		token: Token,
	): Promise<unknown> {
		const cached = this.resolveCache.get(token.h);
		if (cached) return cached.value;
		const inflight = this.resolveInFlight.get(token.h);
		if (inflight) return inflight;

		const loadPromise = (async () => {
			let text: string | null = null;
			if (token.t === "s") {
				const row = await this.client.execute({
					sql: `SELECT payload FROM ${CHECKPOINT_PAYLOADS_TABLE} WHERE hash = ?`,
					args: [token.h],
				});
				text = row.rows[0] ? String(row.rows[0].payload) : null;
				if (text === null) {
					throw new Error(
						`Checkpoint payload missing for execution ${executionId}: hash ${token.h}`,
					);
				}
			} else if (token.k === "ri") {
				const row = await this.journal.execute({
					sql: "SELECT input_json FROM run_inputs WHERE run_id = ?",
					args: [token.r],
				});
				text = row.rows[0] ? String(row.rows[0].input_json) : null;
			} else {
				const column = token.k === "si" ? "input_json" : "output_json";
				const row = await this.journal.execute({
					sql: `SELECT ${column} AS body FROM steps WHERE step_row_id = ?`,
					args: [token.r],
				});
				const body = row.rows[0]?.body;
				text = body === null || body === undefined ? null : String(body);
				if (text !== null) {
					let parsed: unknown;
					try {
						parsed = JSON.parse(text);
					} catch {
						parsed = undefined;
					}
					if (isTruncatedMarker(parsed)) {
						text = await this.stepIoText(executionId, parsed.file);
					}
				}
			}
			if (text === null) {
				throw new Error(
					`Checkpoint journal reference missing for execution ${executionId}: ${JSON.stringify(token)}`,
				);
			}
			if (sha256(text) !== token.h) {
				throw new Error(
					`Checkpoint payload hash mismatch for execution ${executionId}: expected ${token.h}`,
				);
			}
			const value = JSON.parse(text);
			if (value !== null && typeof value === "object") {
				this.hashCache.set(
					value,
					text.length <= INLINE_MAX
						? { hash: token.h, inlineJson: text }
						: { hash: token.h },
				);
			}
			this.cacheResolved(token.h, value, Math.max(text.length * 3, 64));
			return value;
		})();

		this.resolveInFlight.set(token.h, loadPromise);
		try {
			return await loadPromise;
		} finally {
			this.resolveInFlight.delete(token.h);
		}
	}

	private async resolveState(
		executionId: string,
		state: WorkflowStateEntry,
	): Promise<WorkflowStateEntry> {
		const passResolved = new Map<string, Promise<unknown>>();
		const slot = async (value: unknown): Promise<unknown> => {
			if (!isToken(value)) return value;
			let pending = passResolved.get(value.h);
			if (!pending) {
				pending = this.resolveToken(executionId, value);
				passResolved.set(value.h, pending);
			}
			return pending;
		};

		const resolveWorkflowStateValue = async (
			wfState: unknown,
		): Promise<unknown> => {
			const top = await slot(wfState);
			if (!isRecord(top)) return top;
			const out: RecordValue = {};
			for (const [key, val] of Object.entries(top)) {
				const resolvedVal = await slot(val);
				if (key === "completedStages" && isRecord(resolvedVal)) {
					const rCompleted: RecordValue = {};
					for (const [stageId, entry] of Object.entries(resolvedVal)) {
						const rEntry = await slot(entry);
						if (isRecord(rEntry)) {
							const nextEntry = { ...rEntry };
							if ("output" in rEntry) {
								nextEntry.output = await slot(rEntry.output);
							}
							rCompleted[stageId] = nextEntry;
						} else {
							rCompleted[stageId] = rEntry;
						}
					}
					out[key] = rCompleted;
				} else if (key === "pendingCheckFailures" && isRecord(resolvedVal)) {
					const rPending: RecordValue = {};
					for (const [stageId, entry] of Object.entries(resolvedVal)) {
						const rEntry = await slot(entry);
						if (isRecord(rEntry)) {
							const nextEntry = { ...rEntry };
							if ("stageOutput" in rEntry) {
								nextEntry.stageOutput = await slot(rEntry.stageOutput);
							}
							rPending[stageId] = nextEntry;
						} else {
							rPending[stageId] = rEntry;
						}
					}
					out[key] = rPending;
				} else {
					out[key] = resolvedVal;
				}
			}
			return out;
		};

		const resolveCheckpointRecord = async (
			checkpoint: RecordValue,
		): Promise<RecordValue> => {
			const stepData = isRecord(checkpoint.stepData)
				? checkpoint.stepData
				: undefined;
			const resolvedStepData: RecordValue | undefined = stepData
				? {}
				: undefined;
			if (stepData && resolvedStepData) {
				for (const [stepId, entry] of Object.entries(stepData)) {
					if (!isRecord(entry)) {
						resolvedStepData[stepId] = entry;
						continue;
					}
					const resolved = { ...entry };
					if ("input" in entry) resolved.input = await slot(entry.input);
					if ("output" in entry) resolved.output = await slot(entry.output);
					resolvedStepData[stepId] = resolved;
				}
			}
			const completed = checkpoint.completedStepsData;
			const resolvedCheckpoint = { ...checkpoint };
			if ("stepExecutionState" in checkpoint) {
				resolvedCheckpoint.stepExecutionState = await slot(
					checkpoint.stepExecutionState,
				);
			}
			if ("workflowState" in checkpoint) {
				resolvedCheckpoint.workflowState = await resolveWorkflowStateValue(
					checkpoint.workflowState,
				);
			}
			if (resolvedStepData) resolvedCheckpoint.stepData = resolvedStepData;
			if (Array.isArray(completed)) {
				resolvedCheckpoint.completedStepsData = await Promise.all(
					completed.map(async (entry) => {
						if (!isRecord(entry) || !("output" in entry)) return entry;
						return { ...entry, output: await slot(entry.output) };
					}),
				);
			}
			return resolvedCheckpoint;
		};

		const resolveSuspensionValue = async (
			suspension: unknown,
		): Promise<unknown> => {
			const top = await slot(suspension);
			if (!isRecord(top)) return top;
			const out = { ...top };
			if ("checkpoint" in top) {
				const cp = await slot(top.checkpoint);
				out.checkpoint = isRecord(cp) ? await resolveCheckpointRecord(cp) : cp;
			}
			if ("suspendData" in top) {
				out.suspendData = await slot(top.suspendData);
			}
			return out;
		};

		const resolveEvent = async (event: unknown): Promise<unknown> => {
			if (!isRecord(event)) return event;
			const out = { ...event };
			if ("input" in event) out.input = await slot(event.input);
			if ("output" in event) out.output = await slot(event.output);
			if (
				isRecord(event.metadata) &&
				("suspension" in event.metadata || "suspendData" in event.metadata)
			) {
				const meta = { ...event.metadata };
				if ("suspendData" in meta) {
					meta.suspendData = await slot(meta.suspendData);
				}
				if ("suspension" in meta) {
					meta.suspension = await resolveSuspensionValue(meta.suspension);
				}
				out.metadata = meta;
			}
			return out;
		};

		const metadata = isRecord(state.metadata) ? { ...state.metadata } : {};
		const format = metadata[FORMAT_KEY] as { m?: number } | undefined;
		delete metadata[FORMAT_KEY];
		const checkpoint = metadata[RESTART_CHECKPOINT_KEY];
		if (isRecord(checkpoint)) {
			metadata[RESTART_CHECKPOINT_KEY] =
				await resolveCheckpointRecord(checkpoint);
		}

		return {
			...state,
			input: await slot(state.input),
			output: await slot(state.output),
			workflowState:
				state.workflowState !== undefined && state.workflowState !== null
					? ((await resolveWorkflowStateValue(state.workflowState)) as Record<
							string,
							unknown
						>)
					: state.workflowState,
			...(state.suspension !== undefined
				? {
						suspension: (await resolveSuspensionValue(
							state.suspension,
						)) as WorkflowStateEntry["suspension"],
					}
				: {}),
			events: Array.isArray(state.events)
				? ((await Promise.all(
						state.events.map(resolveEvent),
					)) as typeof state.events)
				: state.events,
			metadata:
				format?.m === 0 ? undefined : (metadata as typeof state.metadata),
		};
	}
}

function isCompact(state: WorkflowStateEntry): boolean {
	return (
		isRecord(state.metadata) &&
		isRecord(state.metadata[FORMAT_KEY]) &&
		state.metadata[FORMAT_KEY].v === 2
	);
}
