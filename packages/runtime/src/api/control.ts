/**
 * Run ownership/alive status (backend-gaps #15) — the honest data behind a
 * disabled «Stop all»: which in-progress runs have a LIVE owner process.
 *
 * GET /api/control/runs — every running/evaluating run with:
 *  - ownership "ui": registered in .aqven/ui-processes.json (UiRunController
 *    registry); alive = pid exists, not a zombie, and its ps start signature
 *    matches the launch record (PID-reuse guard, same as UiRunController).
 *  - ownership "external": CLI-launched (no registry entry). A specific run
 *    cannot be attributed to a specific CLI process, so alive = ANY live
 *    `cli.ts run` process exists — coarse but honest best-effort evidence.
 *  - orphan: in-progress with no live owner evidence → a finalize candidate
 *    (scripts/finalize-orphan-runs.mts, dry-run by default).
 *
 * Reads are observation-only (registry file + ps/pgrep, never a signal).
 * settleOrphanedRuns is the reconcile WRITE path (battle 2026-11-25): a
 * running run whose owner pid is provably dead is finalized as aborted with
 * a «process died» reason through the transactional journal finalize — never
 * a fake done, and NEVER while any live-owner evidence exists.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { OrchestratorJobPhase } from "@aqven/db/enums";
import type { Client } from "@libsql/client";
import {
	readControllerInfo,
	resolveControllerPaths,
} from "../controller/paths";
import { executeJournalCommand } from "../journal-read";
import {
	type RunLeaseRow,
	isProcessAlive,
	isRunExecutionLeaseAlive,
	latestStepActivitySql,
} from "../repositories/run-leases";
import type { ApiContext } from "./context";

export interface RunControlStatus {
	runId: string;
	probeId: string;
	status: string;
	startedAt: string;
	matrixId: string | null;
	pipelineRunId?: string | null;
	ownership: "ui" | "external";
	alive: boolean;
	pid: number | null;
	orphan: boolean;
	jobId?: string;
	phase?: OrchestratorJobPhase;
	crashCount?: number;
}

export interface RegistryEntry {
	pid: number;
	startSignature?: string;
	runId?: string;
	launchedAt?: string;
	expectedCommand?: string;
	matrixId?: string;
	action?: { type?: string; n?: number; [key: string]: unknown };
}

export function readRegistry(cwd: string): RegistryEntry[] {
	try {
		const parsed = JSON.parse(
			readFileSync(path.join(cwd, ".aqven", "ui-processes.json"), "utf8"),
		) as { entries?: RegistryEntry[] };
		return Array.isArray(parsed.entries) ? parsed.entries : [];
	} catch {
		return []; // no registry (CLI-only project) — external ownership
	}
}

/** pid alive + not zombie + start signature matches (PID-reuse guard). */
export function entryAlive(entry: RegistryEntry): boolean {
	try {
		process.kill(entry.pid, 0);
	} catch {
		return false;
	}
	const result = spawnSync(
		"ps",
		["-p", String(entry.pid), "-o", "stat=,lstart="],
		{ encoding: "utf8" },
	);
	const match = /^(\S+)\s+(.+)$/.exec(result.stdout.trim());
	if (result.status !== 0 || !match) return false;
	if (match[1].startsWith("Z")) return false;
	// No recorded signature (legacy entry) — pid existence is the evidence.
	return (
		entry.startSignature === undefined || match[2] === entry.startSignature
	);
}

/** Coarse external evidence: any live CLI run-owning process — run, stabilize
 *  (owns every rep of its matrix), resume or replay. Never matches the API/UI
 *  servers (their command lines carry api/main.ts / cli.ts ui|api). The escaped
 *  pattern also keeps the invoking shell's own command line (which quotes the
 *  pattern) from matching itself. Zombies don't count. An observation FAILURE
 *  (pgrep unavailable) is fail-safe alive — never positive death evidence. */
export function anyCliRunAlive(): boolean {
	const result = spawnSync(
		"pgrep",
		[
			"-f",
			"(cli\\.(ts|js) (run|stabilize|resume|replay|pipeline|batch)|worker/entry\\.(ts|js))",
		],
		{ encoding: "utf8" },
	);
	if (result.error || result.status === null) return true;
	if (result.status !== 0) return false;
	const pids = result.stdout.trim().split("\n").filter(Boolean);
	return pids.some((pid) => {
		const stat = spawnSync("ps", ["-p", pid, "-o", "stat="], {
			encoding: "utf8",
		}).stdout.trim();
		return stat.length > 0 && !stat.startsWith("Z");
	});
}

/** Strict dead-owner evidence for the settle path — «never touch a live pid».
 *  dead:    pid gone (ESRCH), zombie, or PID-reuse (start signature / expected
 *           command mismatch — the recorded process no longer exists).
 *  alive:   pid exists and matches the launch record (or EPERM — exists but
 *           not signalable by us).
 *  unknown: pid exists per kill(0) but ps observation failed — NOT death
 *           evidence; the settle path must skip. */
export function deadOwnerEvidence(
	entry: RegistryEntry,
): "dead" | "alive" | "unknown" {
	try {
		process.kill(entry.pid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return "dead";
		return "alive"; // EPERM: the process exists
	}
	const result = spawnSync(
		"ps",
		["-p", String(entry.pid), "-o", "stat=,lstart=,command="],
		{ encoding: "utf8" },
	);
	if (result.error || result.status !== 0) return "unknown";
	const line = result.stdout.trim();
	const match = /^(\S+)\s+(.+)$/.exec(line);
	if (!match) return "unknown";
	if (match[1].startsWith("Z")) return "dead";
	// lstart and command share the line: split on the recorded signature.
	if (entry.startSignature !== undefined) {
		if (!line.includes(entry.startSignature)) return "dead"; // PID reuse
		const command = line
			.slice(line.indexOf(entry.startSignature) + entry.startSignature.length)
			.trim();
		if (
			entry.expectedCommand !== undefined &&
			command !== entry.expectedCommand
		) {
			return "dead"; // PID reuse
		}
	}
	return "alive";
}

/** Find the registry entry owning a run: direct runId link, or the stabilize
 *  entry of its matrix (one detached process owns EVERY rep — the registry
 *  links it to the first rep's runId only). */
export function ownerEntry(
	entries: RegistryEntry[],
	runId: string,
	matrixId: string | null,
): RegistryEntry | undefined {
	return (
		entries.find((entry) => entry.runId === runId) ??
		entries.find(
			(entry) =>
				entry.action?.type === "stabilize" &&
				matrixId !== null &&
				entry.matrixId === matrixId,
		)
	);
}

interface ActiveControllerJobInfo {
	jobId: string;
	phase: OrchestratorJobPhase;
	crashCount: number;
	workerPid: number | null;
}

interface ActiveControllerSnapshot {
	controllerAlive: boolean;
	controllerPid: number | null;
	byRunId: Map<string, ActiveControllerJobInfo>;
	byMatrixId: Map<string, ActiveControllerJobInfo>;
	byPipelineRunId: Map<string, ActiveControllerJobInfo>;
}

async function readActiveControllerSnapshot(
	client: Client,
	options?: { cwd?: string; dbUrl?: string },
): Promise<ActiveControllerSnapshot> {
	const empty: ActiveControllerSnapshot = {
		controllerAlive: false,
		controllerPid: null,
		byRunId: new Map(),
		byMatrixId: new Map(),
		byPipelineRunId: new Map(),
	};
	try {
		const tablesRes = await client.execute(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('controller_lease', 'orchestrator_jobs')",
		);
		const tables = new Set(tablesRes.rows.map((r) => String(r.name)));

		let controllerAlive = false;
		let controllerPid: number | null = null;
		if (tables.has("controller_lease")) {
			const leaseRes = await client.execute(
				"SELECT pid, expires_at FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
			);
			const leaseRow = leaseRes.rows[0];
			if (leaseRow) {
				const pid = Number(leaseRow.pid ?? 0);
				const expMs = Date.parse(String(leaseRow.expires_at ?? ""));
				if (
					isProcessAlive(pid) &&
					Number.isFinite(expMs) &&
					expMs >= Date.now()
				) {
					controllerAlive = true;
					controllerPid = pid;
				}
			}
		}
		if (!controllerAlive && (options?.cwd || options?.dbUrl)) {
			try {
				const ctlPaths = resolveControllerPaths({
					workspaceRoot: options?.cwd,
					dbUrl: options?.dbUrl,
				});
				const ctlInfo = readControllerInfo(ctlPaths.infoFile);
				if (ctlInfo && isProcessAlive(ctlInfo.pid)) {
					controllerAlive = true;
					controllerPid = ctlInfo.pid;
				}
			} catch {
				// Ignore filesystem path inspection errors
			}
		}

		if (tables.has("orchestrator_jobs")) {
			const jobsRes = await client.execute(
				`SELECT job_id, kind, target_id, phase, crash_count, worker_pid, run_id, matrix_id, pipeline_run_id
				 FROM orchestrator_jobs
				 WHERE phase NOT IN ('succeeded', 'failed', 'cancelled')
				 ORDER BY created_at DESC`,
			);
			for (const row of jobsRes.rows) {
				const info: ActiveControllerJobInfo = {
					jobId: String(row.job_id),
					phase: String(row.phase) as OrchestratorJobPhase,
					crashCount: Number(row.crash_count ?? 0),
					workerPid:
						row.worker_pid != null && Number(row.worker_pid) > 0
							? Number(row.worker_pid)
							: null,
				};
				if (typeof row.run_id === "string" && row.run_id.length > 0) {
					if (!empty.byRunId.has(row.run_id)) {
						empty.byRunId.set(row.run_id, info);
					}
				}
				if (typeof row.matrix_id === "string" && row.matrix_id.length > 0) {
					if (!empty.byMatrixId.has(row.matrix_id)) {
						empty.byMatrixId.set(row.matrix_id, info);
					}
				}
				if (
					typeof row.pipeline_run_id === "string" &&
					row.pipeline_run_id.length > 0
				) {
					if (!empty.byPipelineRunId.has(row.pipeline_run_id)) {
						empty.byPipelineRunId.set(row.pipeline_run_id, info);
					}
				}
				const kind = String(row.kind ?? "");
				const targetId = typeof row.target_id === "string" ? row.target_id : "";
				if (
					targetId.length > 0 &&
					(kind === "checkpoint_retry" || kind === "hitl_resume")
				) {
					if (!empty.byRunId.has(targetId)) {
						empty.byRunId.set(targetId, info);
					}
					if (!empty.byPipelineRunId.has(targetId)) {
						empty.byPipelineRunId.set(targetId, info);
					}
				}
			}
		}
		return {
			controllerAlive,
			controllerPid,
			byRunId: empty.byRunId,
			byMatrixId: empty.byMatrixId,
			byPipelineRunId: empty.byPipelineRunId,
		};
	} catch {
		return empty;
	}
}

async function selectActiveRunsWithLeaseColumns(
	client: Client,
	orderDir: "ASC" | "DESC",
): Promise<Array<Record<string, unknown>>> {
	const colsRes = await client.execute("PRAGMA table_info(runs)");
	const cols = new Set(colsRes.rows.map((r) => String(r.name)));
	const hasLease = cols.has("restart_claim_token");
	const hasPipelineRun = cols.has("pipeline_run_id");
	const tablesRes = await client.execute(
		"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'steps'",
	);
	const hasSteps = tablesRes.rows.length > 0;

	const selectParts = [
		"r.run_id",
		"r.probe_id",
		"r.status",
		"r.started_at",
		"r.matrix_id",
		hasPipelineRun ? "r.pipeline_run_id" : "NULL AS pipeline_run_id",
		hasLease ? "r.restart_claim_pid" : "NULL AS restart_claim_pid",
		hasLease ? "r.restart_claimed_at" : "NULL AS restart_claimed_at",
		hasLease ? "r.restart_claim_token" : "NULL AS restart_claim_token",
		hasSteps
			? `${latestStepActivitySql("r", { hasLeaseColumn: hasLease })} AS last_activity_at`
			: "NULL AS last_activity_at",
	];
	const res = await client.execute(
		`SELECT ${selectParts.join(", ")}
		 FROM runs r
		 WHERE r.status IN ('running', 'evaluating')
		 ORDER BY r.started_at ${orderDir}`,
	);
	return res.rows as unknown as Array<Record<string, unknown>>;
}

/** Reconcile settle (battle 2026-11-25): finalize running/evaluating runs whose
 *  owner process is PROVABLY dead as aborted («process died», never a fake
 *  done), through the transactional journal finalize (runs/steps/attempts +
 *  run_orphaned_finalized audit). Live-owner evidence → skipped, never guessed.
 *  A read-only dbUrl skips silently (nothing writable). Returns settled ids. */
export async function settleOrphanedRuns(input: {
	client: Client;
	dbUrl?: string;
	cwd?: string;
}): Promise<string[]> {
	if (input.dbUrl?.includes("mode=ro")) return [];
	const rows = await selectActiveRunsWithLeaseColumns(input.client, "ASC");
	if (rows.length === 0) return [];
	const ctl = await readActiveControllerSnapshot(input.client, {
		cwd: input.cwd,
		dbUrl: input.dbUrl,
	});
	const entries = readRegistry(input.cwd ?? process.cwd());
	let cachedCliAlive: boolean | undefined;
	const getCliAlive = (): boolean => {
		if (cachedCliAlive === undefined) {
			cachedCliAlive = anyCliRunAlive();
		}
		return cachedCliAlive;
	};
	const settled: string[] = [];
	for (const row of rows) {
		const runId = String(row.run_id);
		const matrixId = row.matrix_id == null ? null : String(row.matrix_id);
		const pipelineRunId =
			row.pipeline_run_id == null ? null : String(row.pipeline_run_id);

		// 1. Direct OS PID + heartbeat execution lease (`acquireRestartLease`):
		//    covers Worker Pods, central controller batch hydration (`syncPipelineBatches`),
		//    and live CLI runs. Never settle an actively leased run!
		const hasLeaseToken =
			row.restart_claim_token != null &&
			String(row.restart_claim_token).length > 0;
		if (hasLeaseToken && isRunExecutionLeaseAlive(row as RunLeaseRow)) {
			continue;
		}

		// 2. Active `orchestrator_jobs` ownership (by run_id, matrix_id, or pipeline_run_id),
		//    including `crash_loop_backoff` awaiting automatic checkpoint restart.
		const ctlJob =
			ctl.byRunId.get(runId) ??
			(matrixId ? ctl.byMatrixId.get(matrixId) : undefined) ??
			(pipelineRunId ? ctl.byPipelineRunId.get(pipelineRunId) : undefined);
		if (ctlJob) {
			const workerAlive =
				ctlJob.workerPid !== null && isProcessAlive(ctlJob.workerPid);
			if (ctl.controllerAlive || workerAlive) {
				continue;
			}
		}

		const entry = ownerEntry(entries, runId, matrixId);
		// 3. Startup grace window (<30s) for brand-new unclaimed runs before
		//    `acquireRestartLease` writes `restart_claim_token` (only when not
		//    explicitly proven dead by a registry entry or dead lease token).
		if (
			!entry &&
			!hasLeaseToken &&
			isRunExecutionLeaseAlive(row as RunLeaseRow)
		) {
			continue;
		}

		const dead = entry
			? deadOwnerEvidence(entry) === "dead"
			: hasLeaseToken
				? true
				: !getCliAlive();
		if (!dead) continue;
		const reason = entry
			? `process died: UI-owned pid ${entry.pid} is no longer alive (registry liveness evidence)`
			: hasLeaseToken
				? `process died: execution lease holder pid ${String(row.restart_claim_pid ?? "unknown")} is no longer alive`
				: "process died: no live CLI owner process exists (external run)";
		try {
			await executeJournalCommand(
				"finalize",
				{
					positionals: ["finalize", runId],
					flags: new Map([
						["--orphaned", "true"],
						["--reason", reason],
						["--status", "aborted"],
						["--yes", "true"],
					]),
				},
				{ dbUrl: input.dbUrl, log: () => {}, error: () => {} },
			);
			settled.push(runId);
		} catch {
			// The run reached a terminal state through another path between
			// observation and finalize (or the write conflicted) — nothing to
			// settle; the next reconcile pass re-observes. Never a fake done.
		}
	}
	return settled;
}

export async function runControlStatuses(
	ctx: ApiContext,
	cwd: string = process.cwd(),
): Promise<RunControlStatus[]> {
	const rows = await selectActiveRunsWithLeaseColumns(ctx.client, "DESC");
	if (rows.length === 0) return [];
	const ctl = await readActiveControllerSnapshot(ctx.client, {
		cwd,
		dbUrl: ctx.dbUrl,
	});
	const entries = readRegistry(cwd);
	let cachedCliAlive: boolean | undefined;
	const getCliAlive = (): boolean => {
		if (cachedCliAlive === undefined) {
			cachedCliAlive = anyCliRunAlive();
		}
		return cachedCliAlive;
	};
	return rows.map((row) => {
		const runId = String(row.run_id);
		const matrixId = row.matrix_id == null ? null : String(row.matrix_id);
		const pipelineRunId =
			row.pipeline_run_id == null ? null : String(row.pipeline_run_id);
		const ctlJob =
			ctl.byRunId.get(runId) ??
			(matrixId ? ctl.byMatrixId.get(matrixId) : undefined) ??
			(pipelineRunId ? ctl.byPipelineRunId.get(pipelineRunId) : undefined);
		const base = {
			runId,
			probeId: String(row.probe_id),
			status: String(row.status),
			startedAt: String(row.started_at),
			matrixId,
			pipelineRunId,
		};
		if (ctlJob) {
			const workerAlive =
				ctlJob.workerPid !== null && isProcessAlive(ctlJob.workerPid);
			const leaseAlive = isRunExecutionLeaseAlive(row as RunLeaseRow);
			const alive = ctl.controllerAlive || workerAlive || leaseAlive;
			return {
				...base,
				ownership: "ui" as const,
				alive,
				pid:
					ctlJob.workerPid ??
					(row.restart_claim_pid != null
						? Number(row.restart_claim_pid)
						: null) ??
					ctl.controllerPid,
				orphan: !alive,
				jobId: ctlJob.jobId,
				phase: ctlJob.phase,
				crashCount: ctlJob.crashCount,
			};
		}
		const hasLeaseToken =
			row.restart_claim_token != null &&
			String(row.restart_claim_token).length > 0;
		if (hasLeaseToken && isRunExecutionLeaseAlive(row as RunLeaseRow)) {
			const leasePid = Number(row.restart_claim_pid ?? 0);
			const isControllerOwned =
				ctl.controllerAlive && ctl.controllerPid === leasePid;
			return {
				...base,
				ownership: isControllerOwned ? ("ui" as const) : ("external" as const),
				alive: true,
				pid: leasePid > 0 ? leasePid : null,
				orphan: false,
			};
		}
		const entry = ownerEntry(entries, runId, matrixId);
		if (entry) {
			const alive = entryAlive(entry);
			return {
				...base,
				ownership: "ui" as const,
				alive,
				pid: entry.pid,
				orphan: !alive,
			};
		}
		const cliAlive = getCliAlive();
		return {
			...base,
			ownership: "external" as const,
			alive: cliAlive,
			pid: null,
			orphan: !cliAlive,
		};
	});
}
