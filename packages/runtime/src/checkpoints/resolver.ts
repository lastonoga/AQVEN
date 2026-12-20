/**
 * `$cp: 2` checkpoint token resolver with SHA-256 verification and single-reference
 * coalescing (`resolveInFlight` across concurrent reads + `passResolved` within one state).
 */
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import { CheckpointStateError } from "../errors";
import {
	CHECKPOINT_PAYLOADS_TABLE,
	type CheckpointToken,
	FORMAT_KEY,
	INLINE_MAX,
	RESOLVE_CACHE_BYTES,
	RESTART_CHECKPOINT_KEY,
	type RecordValue,
	type RunIndex,
	isRecord,
	isToken,
	isTruncatedMarker,
	readExternalStepIoText,
	sha256,
} from "./compactor";

export interface CheckpointPayloadResolverOptions {
	getStoreClient: () => Pick<Client, "execute">;
	journalClient: Pick<Client, "execute">;
	dbDir: string | null;
	runs: Map<string, RunIndex>;
	hashCache: WeakMap<object, { hash: string; inlineJson?: string }>;
	resolveCache?: Map<string, { value: unknown; bytes: number }>;
}

export class CheckpointPayloadResolver {
	private readonly getStoreClient: () => Pick<Client, "execute">;
	private readonly journal: Pick<Client, "execute">;
	private readonly dbDir: string | null;
	private readonly runs: Map<string, RunIndex>;
	private readonly hashCache: WeakMap<
		object,
		{ hash: string; inlineJson?: string }
	>;
	readonly resolveCache: Map<string, { value: unknown; bytes: number }>;
	private resolveCacheBytes = 0;
	private readonly resolveInFlight = new Map<string, Promise<unknown>>();

	constructor(options: CheckpointPayloadResolverOptions) {
		this.getStoreClient = options.getStoreClient;
		this.journal = options.journalClient;
		this.dbDir = options.dbDir;
		this.runs = options.runs;
		this.hashCache = options.hashCache;
		this.resolveCache = options.resolveCache ?? new Map();
	}

	clear(): void {
		this.resolveCache.clear();
		this.resolveCacheBytes = 0;
		this.resolveInFlight.clear();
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

	private async resolveToken(
		executionId: string,
		token: CheckpointToken,
	): Promise<unknown> {
		const cached = this.resolveCache.get(token.h);
		if (cached) return cached.value;
		const inflight = this.resolveInFlight.get(token.h);
		if (inflight) return inflight;

		const loadPromise = (async () => {
			let text: string | null = null;
			if (token.t === "s") {
				const row = await this.getStoreClient().execute({
					sql: `SELECT payload FROM ${CHECKPOINT_PAYLOADS_TABLE} WHERE hash = ?`,
					args: [token.h],
				});
				text = row.rows[0] ? String(row.rows[0].payload) : null;
				if (text === null) {
					throw new CheckpointStateError(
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
						text = await readExternalStepIoText(
							this.journal,
							this.dbDir,
							this.runs,
							executionId,
							parsed.file,
						);
					}
				}
			}
			if (text === null) {
				throw new CheckpointStateError(
					`Checkpoint journal reference missing for execution ${executionId}: ${JSON.stringify(token)}`,
				);
			}
			if (sha256(text) !== token.h) {
				throw new CheckpointStateError(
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

	async resolveState(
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
