/**
 * Structured Controller Event Log (`ControllerEventLogger` + `queryControllerLogs`).
 *
 * Features:
 * - Fingerprint coalescing within `60s` (or across the same `jobId` for `worker` stdio)
 *   via `UPDATE controller_events SET repeat_count = repeat_count + 1, last_seen_at = ?`
 * - Third-party Node `Warning:` stderr line downgrade to `debug`
 * - Partitioned ring-buffer retention: `component = 'worker'` non-error stdio/telemetry
 *   is capped separately (`1,500` rows default) so noisy workers can **never** evict
 *   control-plane, `batch`, or `error` history (`5,000` rows default).
 */
import { createHash } from "node:crypto";
import {
	CONTROLLER_LOG_COMPONENTS,
	CONTROLLER_LOG_LEVELS,
	type ControllerLogComponent,
	type ControllerLogLevel,
	isOneOf,
} from "@aqven/db/enums";
import type {
	ControllerLogEntry,
	ControllerLogsQuery,
	ControllerLogsResponse,
} from "@aqven/shared";
import type { Client } from "@libsql/client";

export const DEFAULT_MAX_RETAINED_CONTROLLER_EVENTS = 5_000;
export const DEFAULT_MAX_RETAINED_WORKER_EVENTS = 1_500;
export const DEFAULT_EVENT_DEDUP_WINDOW_MS = 60_000;
const PRUNE_CHECK_EVERY_WRITES = 200;
const MAX_FINGERPRINT_CACHE_ENTRIES = 512;

const THIRD_PARTY_STDERR_WARNING_RE =
	/^(?:\(node:\d+\)\s+(?:\[[\w-]+\]\s+)?[\w]*Warning:|\(Use `node --trace-warnings|Warning:\s)/;

export function classifyWorkerStderrLevel(line: string): ControllerLogLevel {
	const trimmed = line.trim();
	if (THIRD_PARTY_STDERR_WARNING_RE.test(trimmed)) {
		return "debug";
	}
	return "warn";
}

export function normalizeEventMessageForFingerprint(message: string): string {
	return message
		.trim()
		.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<ts>")
		.replace(/\s+/g, " ")
		.slice(0, 400);
}

export function computeControllerEventFingerprint(params: {
	epoch: number;
	component: ControllerLogComponent;
	action: string;
	jobId?: string | null;
	message: string;
}): string {
	const normalized = normalizeEventMessageForFingerprint(params.message);
	return createHash("sha256")
		.update(
			`${params.epoch}|${params.component}|${params.action}|${params.jobId ?? ""}|${normalized}`,
			"utf8",
		)
		.digest("hex")
		.slice(0, 24);
}

export interface RecordControllerEventInput {
	level: ControllerLogLevel;
	component: ControllerLogComponent;
	action: string;
	message: string;
	jobId?: string | null;
	runId?: string | null;
	pipelineRunId?: string | null;
	workerPid?: number | null;
	details?: Record<string, unknown> | null;
	createdAt?: string;
}

export interface ControllerEventLoggerOptions {
	client: Client;
	controllerId: string;
	epoch: number;
	writeToConsole?: boolean;
	/** Max retained control-plane / `batch` / `error` rows (`component != 'worker' OR level = 'error'`). */
	maxRetainedRows?: number;
	/** Max retained non-error `component = 'worker'` rows (`1,500` default). */
	maxWorkerRetainedRows?: number;
	/** Coalescing window in ms for identical event fingerprints (`60_000` default). */
	dedupWindowMs?: number;
	pruneEveryWrites?: number;
}

interface CachedFingerprintEntry {
	eventId: number;
	lastSeenMs: number;
	jobId: string | null;
	isWorkerStdio: boolean;
}

export class ControllerEventLogger {
	private writeChain: Promise<void> = Promise.resolve();
	private closed = false;
	private writesSincePrune = 0;
	private readonly maxRetainedRows: number;
	private readonly maxWorkerRetainedRows: number;
	private readonly dedupWindowMs: number;
	private readonly pruneEveryWrites: number;
	private readonly recentFingerprints = new Map<
		string,
		CachedFingerprintEntry
	>();

	constructor(private readonly opts: ControllerEventLoggerOptions) {
		this.maxRetainedRows =
			opts.maxRetainedRows ?? DEFAULT_MAX_RETAINED_CONTROLLER_EVENTS;
		this.maxWorkerRetainedRows =
			opts.maxWorkerRetainedRows ?? DEFAULT_MAX_RETAINED_WORKER_EVENTS;
		this.dedupWindowMs = opts.dedupWindowMs ?? DEFAULT_EVENT_DEDUP_WINDOW_MS;
		const minCap = Math.min(
			this.maxRetainedRows > 0
				? this.maxRetainedRows
				: PRUNE_CHECK_EVERY_WRITES,
			this.maxWorkerRetainedRows > 0
				? this.maxWorkerRetainedRows
				: PRUNE_CHECK_EVERY_WRITES,
		);
		this.pruneEveryWrites =
			opts.pruneEveryWrites ??
			Math.max(1, Math.min(PRUNE_CHECK_EVERY_WRITES, Math.ceil(minCap / 4)));
	}

	log(input: RecordControllerEventInput): void {
		if (this.closed) return;
		void this.record(input);
	}

	info(
		component: ControllerLogComponent,
		action: string,
		message: string,
		extra?: Omit<
			RecordControllerEventInput,
			"level" | "component" | "action" | "message"
		>,
	): void {
		this.log({ level: "info", component, action, message, ...extra });
	}

	warn(
		component: ControllerLogComponent,
		action: string,
		message: string,
		extra?: Omit<
			RecordControllerEventInput,
			"level" | "component" | "action" | "message"
		>,
	): void {
		this.log({ level: "warn", component, action, message, ...extra });
	}

	error(
		component: ControllerLogComponent,
		action: string,
		message: string,
		extra?: Omit<
			RecordControllerEventInput,
			"level" | "component" | "action" | "message"
		>,
	): void {
		this.log({ level: "error", component, action, message, ...extra });
	}

	debug(
		component: ControllerLogComponent,
		action: string,
		message: string,
		extra?: Omit<
			RecordControllerEventInput,
			"level" | "component" | "action" | "message"
		>,
	): void {
		this.log({ level: "debug", component, action, message, ...extra });
	}

	private rememberFingerprint(fp: string, entry: CachedFingerprintEntry): void {
		if (this.recentFingerprints.has(fp)) {
			this.recentFingerprints.delete(fp);
		} else if (this.recentFingerprints.size >= MAX_FINGERPRINT_CACHE_ENTRIES) {
			const oldestKey = this.recentFingerprints.keys().next().value;
			if (oldestKey !== undefined) {
				this.recentFingerprints.delete(oldestKey);
			}
		}
		this.recentFingerprints.set(fp, entry);
	}

	record(input: RecordControllerEventInput): Promise<number | null> {
		if (this.closed) return Promise.resolve(null);
		const createdAt = input.createdAt ?? new Date().toISOString();
		const createdMs = Date.parse(createdAt);
		const effectiveNowMs = Number.isFinite(createdMs) ? createdMs : Date.now();
		const fingerprint = computeControllerEventFingerprint({
			epoch: this.opts.epoch,
			component: input.component,
			action: input.action,
			jobId: input.jobId,
			message: input.message,
		});
		const isWorkerStdio =
			input.component === "worker" &&
			(input.action === "stdout" || input.action === "stderr");

		let persistedId: number | null = null;
		const next = this.writeChain.then(async () => {
			if (this.closed) return;
			try {
				const cached = this.recentFingerprints.get(fingerprint);
				const canCoalesce =
					cached !== undefined &&
					this.dedupWindowMs > 0 &&
					((isWorkerStdio &&
						input.jobId != null &&
						cached.jobId === input.jobId) ||
						effectiveNowMs - cached.lastSeenMs <= this.dedupWindowMs);

				if (canCoalesce && cached) {
					const updated = await this.opts.client.execute({
						sql: `UPDATE controller_events
						      SET repeat_count = COALESCE(repeat_count, 1) + 1,
						          last_seen_at = ?
						      WHERE event_id = ?`,
						args: [createdAt, cached.eventId],
					});
					if (updated.rowsAffected === 1) {
						cached.lastSeenMs = effectiveNowMs;
						this.rememberFingerprint(fingerprint, cached);
						persistedId = cached.eventId;
						return;
					}
					this.recentFingerprints.delete(fingerprint);
				}

				if (this.opts.writeToConsole) {
					const tag = `[${createdAt}] [epoch=${this.opts.epoch}] [${input.level.toUpperCase()}] [${input.component}:${input.action}]`;
					const line = `${tag} ${input.message}`;
					if (input.level === "error" || input.level === "warn") {
						console.error(line);
					} else {
						console.log(line);
					}
				}

				const detailsJson =
					input.details != null ? JSON.stringify(input.details) : null;
				const res = await this.opts.client.execute({
					sql: `INSERT INTO controller_events (
					        controller_id, epoch, level, component, action, message,
					        fingerprint, repeat_count, last_seen_at,
					        job_id, run_id, pipeline_run_id, worker_pid, details_json, created_at
					      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
					args: [
						this.opts.controllerId,
						this.opts.epoch,
						input.level,
						input.component,
						input.action,
						input.message,
						fingerprint,
						createdAt,
						input.jobId ?? null,
						input.runId ?? null,
						input.pipelineRunId ?? null,
						input.workerPid ?? null,
						detailsJson,
						createdAt,
					],
				});
				if (res.lastInsertRowid !== undefined) {
					persistedId = Number(res.lastInsertRowid);
					this.rememberFingerprint(fingerprint, {
						eventId: persistedId,
						lastSeenMs: effectiveNowMs,
						jobId: input.jobId ?? null,
						isWorkerStdio,
					});
				}

				this.writesSincePrune += 1;
				if (this.writesSincePrune >= this.pruneEveryWrites) {
					this.writesSincePrune = 0;
					await this.prunePartitions();
				}
			} catch {
				// Best-effort telemetry write; never crash the control plane on log I/O
			}
		});
		this.writeChain = next;
		return next.then(() => persistedId);
	}

	async prunePartitions(): Promise<void> {
		if (this.maxWorkerRetainedRows > 0) {
			await this.opts.client.execute({
				sql: `DELETE FROM controller_events
				      WHERE component = 'worker'
				        AND level != 'error'
				        AND event_id <= COALESCE(
				          (SELECT event_id FROM controller_events
				           WHERE component = 'worker' AND level != 'error'
				           ORDER BY event_id DESC
				           LIMIT 1 OFFSET ?),
				          -1
				        )`,
				args: [this.maxWorkerRetainedRows],
			});
		}
		if (this.maxRetainedRows > 0) {
			await this.opts.client.execute({
				sql: `DELETE FROM controller_events
				      WHERE (component != 'worker' OR level = 'error')
				        AND event_id <= COALESCE(
				          (SELECT event_id FROM controller_events
				           WHERE (component != 'worker' OR level = 'error')
				           ORDER BY event_id DESC
				           LIMIT 1 OFFSET ?),
				          -1
				        )`,
				args: [this.maxRetainedRows],
			});
		}
	}

	async flush(): Promise<void> {
		await this.writeChain;
	}

	async close(): Promise<void> {
		await this.flush();
		this.closed = true;
	}
}

function parseDetailsJson(raw: unknown): Record<string, unknown> | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: { value: parsed };
	} catch {
		return null;
	}
}

function mapControllerLogRow(row: Record<string, unknown>): ControllerLogEntry {
	const rawLevel = String(row.level ?? "info");
	const rawComp = String(row.component ?? "daemon");
	return {
		eventId: Number(row.event_id ?? 0),
		controllerId: String(row.controller_id ?? ""),
		epoch: Number(row.epoch ?? 1),
		level: isOneOf(CONTROLLER_LOG_LEVELS, rawLevel) ? rawLevel : "info",
		component: isOneOf(CONTROLLER_LOG_COMPONENTS, rawComp) ? rawComp : "daemon",
		action: String(row.action ?? ""),
		message: String(row.message ?? ""),
		fingerprint: row.fingerprint != null ? String(row.fingerprint) : null,
		repeatCount: Number(row.repeat_count ?? 1),
		lastSeenAt: row.last_seen_at != null ? String(row.last_seen_at) : null,
		jobId: row.job_id != null ? String(row.job_id) : null,
		runId: row.run_id != null ? String(row.run_id) : null,
		pipelineRunId:
			row.pipeline_run_id != null ? String(row.pipeline_run_id) : null,
		workerPid: row.worker_pid != null ? Number(row.worker_pid) : null,
		details: parseDetailsJson(row.details_json),
		createdAt: String(row.created_at ?? ""),
	};
}

export async function queryControllerLogs(
	client: Client,
	query: ControllerLogsQuery = {},
): Promise<ControllerLogsResponse> {
	const limit = Math.max(1, Math.trunc(query.limit ?? 100));
	const offset = Math.max(0, Math.trunc(query.offset ?? 0));

	const emptyCountsByLevel: Record<string, number> = Object.fromEntries(
		CONTROLLER_LOG_LEVELS.map((l) => [l, 0]),
	);
	const emptyCountsByComponent: Record<string, number> = Object.fromEntries(
		CONTROLLER_LOG_COMPONENTS.map((c) => [c, 0]),
	);

	try {
		const tableCheck = await client.execute(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'controller_events'",
		);
		if (tableCheck.rows.length === 0) {
			return {
				items: [],
				total: 0,
				filteredTotal: 0,
				limit,
				offset,
				epochs: [],
				countsByLevel: emptyCountsByLevel,
				countsByComponent: emptyCountsByComponent,
			};
		}
	} catch {
		return {
			items: [],
			total: 0,
			filteredTotal: 0,
			limit,
			offset,
			epochs: [],
			countsByLevel: emptyCountsByLevel,
			countsByComponent: emptyCountsByComponent,
		};
	}

	const baseClauses: string[] = [];
	const baseArgs: Array<string | number> = [];

	if (query.epoch !== undefined && Number.isInteger(query.epoch)) {
		baseClauses.push("epoch = ?");
		baseArgs.push(query.epoch);
	}
	if (query.jobId) {
		baseClauses.push("(job_id = ? OR substr(job_id, 1, ?) = ?)");
		baseArgs.push(query.jobId, query.jobId.length, query.jobId);
	}
	if (query.runId) {
		baseClauses.push("(run_id = ? OR substr(run_id, 1, ?) = ?)");
		baseArgs.push(query.runId, query.runId.length, query.runId);
	}
	if (query.pipelineRunId) {
		baseClauses.push(
			"(pipeline_run_id = ? OR substr(pipeline_run_id, 1, ?) = ?)",
		);
		baseArgs.push(
			query.pipelineRunId,
			query.pipelineRunId.length,
			query.pipelineRunId,
		);
	}
	if (query.q?.trim()) {
		const like = `%${query.q.trim().toLowerCase()}%`;
		baseClauses.push(
			`(LOWER(message) LIKE ? OR LOWER(action) LIKE ? OR LOWER(COALESCE(job_id, '')) LIKE ? OR LOWER(COALESCE(run_id, '')) LIKE ? OR LOWER(COALESCE(pipeline_run_id, '')) LIKE ? OR LOWER(COALESCE(details_json, '')) LIKE ?)`,
		);
		baseArgs.push(like, like, like, like, like, like);
	}

	const filterClauses = [...baseClauses];
	const filterArgs = [...baseArgs];

	if (query.level && query.level.length > 0) {
		const valid = query.level.filter((l) => isOneOf(CONTROLLER_LOG_LEVELS, l));
		if (valid.length > 0) {
			filterClauses.push(`level IN (${valid.map(() => "?").join(", ")})`);
			filterArgs.push(...valid);
		}
	}
	if (query.component && query.component.length > 0) {
		const valid = query.component.filter((c) =>
			isOneOf(CONTROLLER_LOG_COMPONENTS, c),
		);
		if (valid.length > 0) {
			filterClauses.push(`component IN (${valid.map(() => "?").join(", ")})`);
			filterArgs.push(...valid);
		}
	}

	const baseWhere =
		baseClauses.length > 0 ? `WHERE ${baseClauses.join(" AND ")}` : "";
	const filterWhere =
		filterClauses.length > 0 ? `WHERE ${filterClauses.join(" AND ")}` : "";

	const [
		totalRes,
		filteredCountRes,
		epochsRes,
		levelCountsRes,
		compCountsRes,
		itemsRes,
	] = await Promise.all([
		client.execute("SELECT COUNT(*) AS cnt FROM controller_events"),
		client.execute({
			sql: `SELECT COUNT(*) AS cnt FROM controller_events ${filterWhere}`,
			args: filterArgs,
		}),
		client.execute(
			"SELECT DISTINCT epoch FROM controller_events ORDER BY epoch DESC",
		),
		client.execute({
			sql: `SELECT level, COUNT(*) AS cnt FROM controller_events ${baseWhere} GROUP BY level`,
			args: baseArgs,
		}),
		client.execute({
			sql: `SELECT component, COUNT(*) AS cnt FROM controller_events ${baseWhere} GROUP BY component`,
			args: baseArgs,
		}),
		client.execute({
			sql: `SELECT * FROM controller_events ${filterWhere} ORDER BY event_id DESC LIMIT ? OFFSET ?`,
			args: [...filterArgs, limit, offset],
		}),
	]);

	const countsByLevel = { ...emptyCountsByLevel };
	for (const row of levelCountsRes.rows) {
		const k = String(row.level ?? "");
		countsByLevel[k] = Number(row.cnt ?? 0);
	}

	const countsByComponent = { ...emptyCountsByComponent };
	for (const row of compCountsRes.rows) {
		const k = String(row.component ?? "");
		countsByComponent[k] = Number(row.cnt ?? 0);
	}

	return {
		items: itemsRes.rows.map((r) =>
			mapControllerLogRow(r as unknown as Record<string, unknown>),
		),
		total: Number(totalRes.rows[0]?.cnt ?? 0),
		filteredTotal: Number(filteredCountRes.rows[0]?.cnt ?? 0),
		limit,
		offset,
		epochs: epochsRes.rows.map((r) => Number(r.epoch ?? 1)),
		countsByLevel,
		countsByComponent,
	};
}
