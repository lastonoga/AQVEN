/**
 * Content-addressed `$cp: 2` payload hash compaction and historical
 * `event.metadata.suspension.checkpoint` pruning for VoltAgent workflow states.
 */
import { stableStringify } from "@aqven/core";
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import {
	CHECKPOINT_PAYLOADS_TABLE,
	type CheckpointToken,
	FORMAT_KEY,
	INLINE_MAX,
	RESOLVE_CACHE_BYTES,
	RESTART_CHECKPOINT_KEY,
	type RecordValue,
	type RunIndex,
	type SlotHint,
	type StepRef,
	isRecord,
	isToken,
	isTruncatedMarker,
	readExternalStepIoText,
	sha256,
} from "./tokens";

export * from "./tokens";

export interface CheckpointPayloadCompactorOptions {
	getStoreClient: () => Pick<Client, "execute">;
	journalClient: Pick<Client, "execute">;
	dbDir: string | null;
	runs: Map<string, RunIndex>;
	hashCache: WeakMap<object, { hash: string; inlineJson?: string }>;
}

export class CheckpointPayloadCompactor {
	private readonly getStoreClient: () => Pick<Client, "execute">;
	private readonly journal: Pick<Client, "execute">;
	private readonly dbDir: string | null;
	private readonly runs: Map<string, RunIndex>;
	private readonly hashCache: WeakMap<
		object,
		{ hash: string; inlineJson?: string }
	>;
	private readonly stringHashes = new Map<string, string>();
	private stringHashBytes = 0;

	constructor(options: CheckpointPayloadCompactorOptions) {
		this.getStoreClient = options.getStoreClient;
		this.journal = options.journalClient;
		this.dbDir = options.dbDir;
		this.runs = options.runs;
		this.hashCache = options.hashCache;
	}

	releaseExecution(executionId: string): void {
		this.runs.delete(executionId);
		if (this.runs.size === 0 && this.stringHashes.size > 0) {
			this.stringHashes.clear();
			this.stringHashBytes = 0;
		}
	}

	clear(): void {
		this.runs.clear();
		this.stringHashes.clear();
		this.stringHashBytes = 0;
	}

	private runIndex(runId: string): RunIndex {
		let index = this.runs.get(runId);
		if (!index) {
			index = { steps: new Map(), fileHashes: new Map() };
			this.runs.set(runId, index);
		}
		return index;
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
			const body = await readExternalStepIoText(
				this.journal,
				this.dbDir,
				this.runs,
				runId,
				parsed.file,
			);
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

	private async referenceFor(
		runId: string,
		serialized: string | undefined,
		serialize: () => string,
		hash: string,
		hint: SlotHint | undefined,
		pending: Map<string, string>,
	): Promise<CheckpointToken> {
		if (hint?.kind === "ri") {
			if ((await this.runInputHash(runId)) === hash) {
				return { $cp: 2, t: "j", k: "ri", r: runId, h: hash };
			}
		} else if (hint && hint.stepId !== undefined) {
			let ref = await this.stepRef(runId, hint.stepId, false);
			if (ref && ref[hint.kind] !== hash) {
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
				const existing = await this.getStoreClient().execute({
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

	async compactState(
		executionId: string,
		state: WorkflowStateEntry,
		pending: Map<string, string>,
	): Promise<WorkflowStateEntry> {
		const pass = new Map<object, unknown>();
		const slot = async (
			value: unknown,
			hint: SlotHint | undefined,
			snapshot: boolean,
		): Promise<unknown> => {
			if (value === null || value === undefined || isToken(value)) return value;
			if (typeof value === "string") {
				if (value.length <= INLINE_MAX) return value;
				const { hash, serialized } = this.cachedStringHash(value);
				return this.referenceFor(
					executionId,
					serialized,
					() => stableStringify(value),
					hash,
					hint,
					pending,
				);
			}
			if (typeof value !== "object") return value;
			const seen = pass.get(value);
			if (seen !== undefined) return seen;
			const computed = snapshot
				? this.cachedHash(value)
				: (() => {
						const text = stableStringify(value);
						return {
							hash: sha256(text),
							inlineJson: text.length <= INLINE_MAX ? text : undefined,
							serialized: text,
						};
					})();
			const result =
				computed.inlineJson !== undefined
					? value
					: await this.referenceFor(
							executionId,
							computed.serialized,
							() => stableStringify(value),
							computed.hash,
							hint,
							pending,
						);
			pass.set(value, result);
			return result;
		};

		const compactWorkflowStateValue = async (
			wfState: unknown,
		): Promise<unknown> => {
			if (wfState === null || wfState === undefined || isToken(wfState)) {
				return wfState;
			}
			if (!isRecord(wfState)) return slot(wfState, undefined, false);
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
			if (!isRecord(suspension)) return slot(suspension, undefined, false);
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
}
