/**
 * VoltAgent LibSQL memory adapter wrapper with `$cp: 2` content-addressed
 * checkpoint deduplication and size/inline-media guards.
 */
import path from "node:path";
import { wrapSqliteResilientClient } from "@aqven/db";
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import { LibSQLMemoryAdapter } from "@voltagent/libsql";
import { CheckpointStateError } from "../errors";
import {
	CHECKPOINT_PAYLOADS_TABLE,
	CheckpointPayloadCompactor,
	MAX_WORKFLOW_STATE_BYTES,
	RESTART_CHECKPOINT_KEY,
	type RunIndex,
	assertBoundedWorkflowState,
	isCompact,
} from "./compactor";
import { CheckpointPayloadResolver } from "./resolver";

export {
	CHECKPOINT_PAYLOADS_TABLE,
	MAX_WORKFLOW_STATE_BYTES,
	RESTART_CHECKPOINT_KEY,
	assertBoundedWorkflowState,
};

export interface PlatformMemoryAdapterOptions {
	url: string;
	tablePrefix?: string;
	/** Runtime journal client (`steps` / `run_inputs` / `runs` reads). */
	journalClient: Client;
}

export class PlatformMemoryAdapter extends LibSQLMemoryAdapter {
	private payloadsReady = false;
	private skipBudgetAssertionDepth = 0;
	private readonly runs: Map<string, RunIndex>;
	private readonly hashCache: WeakMap<
		object,
		{ hash: string; inlineJson?: string }
	>;
	private readonly resolveCache: Map<string, { value: unknown; bytes: number }>;
	private readonly compactor: CheckpointPayloadCompactor;
	private readonly resolver: CheckpointPayloadResolver;

	constructor(options: PlatformMemoryAdapterOptions) {
		super({ url: options.url, tablePrefix: options.tablePrefix });
		this.client = wrapSqliteResilientClient(this.client);
		const dbDir = options.url.startsWith("file:")
			? path.dirname(options.url.slice("file:".length))
			: null;
		this.runs = new Map<string, RunIndex>();
		this.hashCache = new WeakMap<
			object,
			{ hash: string; inlineJson?: string }
		>();
		this.resolveCache = new Map<string, { value: unknown; bytes: number }>();
		const shared = {
			getStoreClient: () => this.client,
			journalClient: options.journalClient,
			dbDir,
			runs: this.runs,
			hashCache: this.hashCache,
			resolveCache: this.resolveCache,
		};
		this.compactor = new CheckpointPayloadCompactor(shared);
		this.resolver = new CheckpointPayloadResolver(shared);
	}

	protected override async initialize(): Promise<void> {
		await super.initialize();
		if (this.payloadsReady) return;
		// Override @voltagent/libsql's 5000ms busy_timeout so 100+ parallel
		// workflow checkpoint writes never fail on transient WAL contention.
		await this.client
			.execute("PRAGMA journal_mode = WAL")
			.catch(() => undefined);
		await this.client
			.execute("PRAGMA synchronous = NORMAL")
			.catch(() => undefined);
		await this.client
			.execute("PRAGMA busy_timeout = 60000")
			.catch(() => undefined);
		await this.client.execute(`
			CREATE TABLE IF NOT EXISTS ${CHECKPOINT_PAYLOADS_TABLE} (
				hash TEXT PRIMARY KEY,
				payload TEXT NOT NULL,
				created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
			)`);
		this.payloadsReady = true;
	}

	override async setWorkflowState(
		executionId: string,
		state: WorkflowStateEntry,
	): Promise<void> {
		if (this.skipBudgetAssertionDepth === 0) {
			assertBoundedWorkflowState(executionId, state);
		}
		await this.initialize();
		const pending = new Map<string, string>();
		const compacted = await this.compactor.compactState(
			executionId,
			state,
			pending,
		);
		if (pending.size > 0) {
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
		return this.resolver.resolveState(executionId, state);
	}

	override async updateWorkflowState(
		executionId: string,
		updates: Partial<WorkflowStateEntry>,
	): Promise<void> {
		const existing = await super.getWorkflowState(executionId);
		if (!existing) {
			throw new CheckpointStateError(`Workflow state ${executionId} not found`);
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
				isCompact(state) ? this.resolver.resolveState(state.id, state) : state,
			),
		);
	}

	override async getSuspendedWorkflowStates(
		workflowId: string,
	): Promise<WorkflowStateEntry[]> {
		const states = await super.getSuspendedWorkflowStates(workflowId);
		return Promise.all(
			states.map((state) =>
				isCompact(state) ? this.resolver.resolveState(state.id, state) : state,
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
		this.compactor.releaseExecution(executionId);
	}

	/**
	 * Shrink an existing oversized `voltagent_memory_workflow_states` row in place
	 * so parallel resumes never hydrate multiple oversized rows simultaneously.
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
		this.compactor.clear();
		this.resolver.clear();
		await super.close();
	}
}

export { PlatformMemoryAdapter as CheckpointDedupStorage };
export type CheckpointDedupStorageOptions = PlatformMemoryAdapterOptions;
