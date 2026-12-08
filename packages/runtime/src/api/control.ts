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
import type { Client } from "@libsql/client";
import { executeJournalCommand } from "../journal-read";
import type { ApiContext } from "./context";

export interface RunControlStatus {
	runId: string;
	probeId: string;
	status: string;
	startedAt: string;
	matrixId: string | null;
	ownership: "ui" | "external";
	alive: boolean;
	pid: number | null;
	orphan: boolean;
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
		["-f", "cli\\.ts (run|stabilize|resume|replay|pipeline)"],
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
	const rows = (
		await input.client.execute(
			`SELECT run_id, matrix_id FROM runs
			 WHERE status IN ('running', 'evaluating') ORDER BY started_at`,
		)
	).rows;
	if (rows.length === 0) return [];
	const entries = readRegistry(input.cwd ?? process.cwd());
	const cliAlive = anyCliRunAlive();
	const settled: string[] = [];
	for (const row of rows) {
		const runId = String(row.run_id);
		const matrixId = row.matrix_id == null ? null : String(row.matrix_id);
		const entry = ownerEntry(entries, runId, matrixId);
		const dead = entry ? deadOwnerEvidence(entry) === "dead" : !cliAlive;
		if (!dead) continue;
		const reason = entry
			? `process died: UI-owned pid ${entry.pid} is no longer alive (registry liveness evidence)`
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
	const rows = (
		await ctx.client.execute(
			`SELECT run_id, probe_id, status, started_at, matrix_id FROM runs
			 WHERE status IN ('running', 'evaluating') ORDER BY started_at DESC`,
		)
	).rows;
	if (rows.length === 0) return [];
	const entries = readRegistry(cwd);
	const cliAlive = anyCliRunAlive();
	return rows.map((row) => {
		const runId = String(row.run_id);
		const matrixId = row.matrix_id == null ? null : String(row.matrix_id);
		const entry = ownerEntry(entries, runId, matrixId);
		const base = {
			runId,
			probeId: String(row.probe_id),
			status: String(row.status),
			startedAt: String(row.started_at),
			matrixId: row.matrix_id == null ? null : String(row.matrix_id),
		};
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
		return {
			...base,
			ownership: "external" as const,
			alive: cliAlive,
			pid: null,
			orphan: !cliAlive,
		};
	});
}
