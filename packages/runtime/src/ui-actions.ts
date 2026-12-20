import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { AqvenStateError } from "@aqven/core";
import type { RunKind } from "@aqven/db";
import { type AcceptanceRecord, Journal } from "@aqven/journal";
import type { Client } from "@libsql/client";
import { settleOrphanedRuns } from "./api/control";
import { RuntimeValidationError } from "./errors";
import { executeJournalCommand } from "./journal-read";
import type { RunGoldenDeriveResult } from "./run-golden";

export type PlatformAction =
	| {
			type: "run";
			probeId: string;
			kind: RunKind;
			dataset: string;
			smokeLimit?: number;
			confirmedSmokeRunId?: string;
			options?: LaunchOptions;
	  }
	| {
			type: "stabilize";
			probeId: string;
			dataset: string;
			n: number;
			confirmedSmokeRunId?: string;
			options?: LaunchOptions;
	  }
	| { type: "resume"; runId: string; restart: boolean }
	| { type: "replay"; runId: string; stepId: string };

/** CLI launch options forwarded from the JSON launch contract (gap #14). */
export interface LaunchOptions {
	concurrency?: string;
	retry?: string;
	model?: string;
	matrix?: string;
	variant?: Record<string, string | number>;
	force?: boolean;
	/** Parallel-reps pool size K (owner @101, stabilize only): integer 1..10.
	 *  Absent or 1 → no --parallel-reps flag (byte-identical sequential argv). */
	parallelReps?: number;
}

function appendLaunchOptions(args: string[], options?: LaunchOptions): void {
	if (!options) return;
	if (options.concurrency) args.push("--concurrency", options.concurrency);
	if (options.retry) args.push("--retry", options.retry);
	if (options.model) args.push("--model", options.model);
	if (options.matrix) args.push("--matrix", options.matrix);
	if (options.variant && Object.keys(options.variant).length > 0) {
		args.push(
			"--variant",
			Object.entries(options.variant)
				.map(([k, v]) => `${k}=${v}`)
				.join(","),
		);
	}
	if (options.force) args.push("--force");
	if (options.parallelReps !== undefined && options.parallelReps > 1) {
		args.push("--parallel-reps", String(options.parallelReps));
	}
}

export interface PlatformInvocation {
	command: string;
	args: string[];
	cwd: string;
	detached: true;
}

export interface UiLaunchHandle {
	pid: number;
	launchId: string;
}

/** Direct Node + tsx loaders make the recorded pid the signal-owning CLI process. */
export function buildPlatformInvocation(input: {
	cwd: string;
	launchId: string;
	action: PlatformAction;
}): PlatformInvocation {
	const args = [
		"--conditions=@aqven/source",
		"--require",
		path.join(input.cwd, "node_modules/tsx/dist/preflight.cjs"),
		"--import",
		pathToFileURL(path.join(input.cwd, "node_modules/tsx/dist/loader.mjs"))
			.href,
	];
	if (existsSync(path.join(input.cwd, ".env"))) args.push("--env-file=.env");
	args.push(path.join(input.cwd, "packages/runtime/src/cli.ts"));
	if (input.action.type === "run") {
		args.push("run", input.action.probeId, "--dataset", input.action.dataset);
		if (input.action.kind === "smoke") {
			args.push("--smoke", String(input.action.smokeLimit ?? 2));
		} else {
			args.push("--full");
		}
		appendLaunchOptions(args, input.action.options);
	} else if (input.action.type === "stabilize") {
		args.push(
			"stabilize",
			input.action.probeId,
			"--dataset",
			input.action.dataset,
			"-n",
			String(input.action.n),
		);
		appendLaunchOptions(args, input.action.options);
	} else {
		args.push("resume", input.action.runId);
		if (input.action.type === "resume" && input.action.restart) {
			args.push("--restart");
		}
		if (input.action.type === "replay") {
			args.push("--step", input.action.stepId);
		}
	}
	args.push("--ui-launch", input.launchId);
	return {
		command: process.execPath,
		args,
		cwd: input.cwd,
		detached: true,
	};
}

interface ProcessEntry {
	pid: number;
	launchedAt: string;
	startSignature: string;
	launchId?: string;
	expectedCommand?: string;
	action: PlatformAction;
	runId?: string;
	matrixId?: string;
	paused: boolean;
	audited: boolean;
}

interface ProcessObservation {
	alive: boolean;
	paused: boolean;
	signature: string;
	command: string;
}

export type UiRunReference = Record<string, unknown>;

export type UiRunControl =
	| { ownership: "external" }
	| {
			ownership: "ui";
			pid: number;
			alive: boolean;
			paused: boolean;
	  };

interface UiRunControllerOptions {
	client: Client;
	cwd?: string;
	dbUrl?: string;
	now?: () => Date;
	spawnProcess?: (invocation: PlatformInvocation) => ChildProcess;
}

function observeProcess(pid: number): ProcessObservation {
	try {
		process.kill(pid, 0);
	} catch {
		return { alive: false, paused: false, signature: "", command: "" };
	}
	const result = spawnSync("ps", ["-p", String(pid), "-o", "stat=,lstart="], {
		encoding: "utf8",
	});
	const line = result.stdout.trim();
	const match = /^(\S+)\s+(.+)$/.exec(line);
	if (result.status !== 0 || !match) {
		return { alive: false, paused: false, signature: "", command: "" };
	}
	const command = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
		encoding: "utf8",
	}).stdout.trim();
	return {
		alive: !match[1].startsWith("Z"),
		paused: match[1].includes("T"),
		signature: match[2],
		command,
	};
}

function assertRunIdInput(runId: string): void {
	if (!/^[a-zA-Z0-9-]+$/.test(runId) || runId.length > 128) {
		throw new RuntimeValidationError(
			`Run "${runId}" not found: invalid run id`,
		);
	}
}

export type DurableReplayState = "missing" | "running" | "terminal";

/** Read the same VoltAgent execution row that resumeProbe() requires. */
export async function readDurableReplayState(
	client: Client,
	run: Record<string, unknown>,
): Promise<DurableReplayState> {
	const executionId = run.workflow_execution_id
		? String(run.workflow_execution_id)
		: undefined;
	if (!executionId) return "missing";
	const table = await client.execute(
		"SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'voltagent_memory_workflow_states'",
	);
	if (table.rows.length === 0) return "missing";
	const state = await client.execute({
		sql: "SELECT status FROM voltagent_memory_workflow_states WHERE id = ?",
		args: [executionId],
	});
	if (!state.rows[0]) return "missing";
	return String(state.rows[0].status) === "running" ? "running" : "terminal";
}

export function replayDisabledReason(input: {
	graphAvailable: boolean;
	topLevel: boolean;
	stepFailed: boolean;
	durableState: DurableReplayState;
	runStatus: string;
}): string | undefined {
	if (!input.graphAvailable) {
		return "No workflow graph is recorded; the replay target cannot be verified as top-level";
	}
	if (!input.topLevel) {
		return "Replay is disabled: only exact top-level workflow steps are replayable; nested/foreach item ids are not resume targets";
	}
	if (!input.stepFailed) {
		return "Replay requires a failed/error step in the source run";
	}
	if (input.runStatus === "aborted" || input.durableState === "running") {
		return "The source execution is stopped or crashed; use Restart run for crash recovery instead of timeTravel";
	}
	if (input.durableState === "missing") {
		return "No durable workflow state is recorded for this run";
	}
	if (input.runStatus !== "error") {
		return "Replay requires a failed run with a terminal durable execution";
	}
	return undefined;
}

export interface SmokeReviewState {
	latest?: { runId: string; status: string; startedAt: string };
	accepted: boolean;
	/** The acceptance ENTITY record (owner §8.5) when the gate is satisfied
	 * by it; null/undefined for legacy event-only acceptance or none. */
	record?: AcceptanceRecord | null;
}

export async function readSmokeReviewState(
	client: Client,
	input: { probeId: string; probeHash: string; dataset: string },
): Promise<SmokeReviewState> {
	const latest = await client.execute({
		sql: `SELECT run_id, status, started_at FROM runs
		      WHERE probe_id = ? AND probe_hash = ? AND dataset_ref = ? AND kind = 'smoke'
		      ORDER BY started_at DESC LIMIT 1`,
		args: [input.probeId, input.probeHash, input.dataset],
	});
	const row = latest.rows[0];
	if (!row) return { accepted: false };
	const state = {
		runId: String(row.run_id),
		status: String(row.status),
		startedAt: String(row.started_at),
	};
	if (state.status !== "done") return { latest: state, accepted: false };
	// Gate reads the acceptance ENTITY (§8.5): the latest record for this
	// probe_hash + dataset must accept THIS latest smoke — a newer smoke
	// lapses the old acceptance (owner must review the new one).
	const journal = new Journal(client);
	let record: AcceptanceRecord | null = null;
	try {
		record = await journal.latestAcceptance(
			input.probeId,
			input.probeHash,
			input.dataset,
		);
	} catch {
		// Pre-migration DB without the acceptance table: legacy event path.
		record = null;
	}
	if (record && record.smokeRunId === state.runId) {
		return { latest: state, accepted: true, record };
	}
	// Legacy audit trail: acceptances recorded as events before the entity
	// existed keep their gate (append-only history is never invalidated).
	const accepted = await client.execute({
		sql: "SELECT event_id FROM run_events WHERE run_id = ? AND type = 'ui_smoke_accepted' LIMIT 1",
		args: [state.runId],
	});
	return {
		latest: state,
		accepted: accepted.rows.length > 0,
		record: null,
	};
}

export class RunGoldenRecomputeConflictError extends AqvenStateError {
	constructor(runId: string) {
		super(
			`Run-golden recompute for run ${runId} is already in flight; wait for it to finish`,
			{ code: "run_golden_recompute_conflict", httpStatus: 409 },
		);
		this.name = "RunGoldenRecomputeConflictError";
	}
}

/** Run-vs-golden report recompute behind POST /ui-actions/run-golden-recompute
 * (owner 2026-11-24). Deterministic derive refresh, not an LLM run: no
 * owner-confirm gate. Same semantics as matrix recompute — one recompute at a
 * time per run; a concurrent request conflicts (409) instead of duplicating
 * the embedding work. */
export class RunGoldenRecomputeController {
	private readonly client: Client;
	private readonly derive: (input: {
		runId: string;
		probeId: string;
	}) => Promise<RunGoldenDeriveResult>;
	private readonly inFlight = new Set<string>();

	constructor(options: {
		client: Client;
		derive: (input: {
			runId: string;
			probeId: string;
		}) => Promise<RunGoldenDeriveResult>;
	}) {
		this.client = options.client;
		this.derive = options.derive;
	}

	async recompute(runIdInput: string): Promise<{ runId: string }> {
		assertRunIdInput(runIdInput);
		const result = await this.client.execute({
			sql: `SELECT run_id, probe_id FROM runs
			      WHERE run_id = ? OR run_id LIKE ? ORDER BY started_at DESC`,
			args: [runIdInput, `${runIdInput}%`],
		});
		if (result.rows.length !== 1) {
			throw new RuntimeValidationError(
				`Run "${runIdInput}" not found (or ambiguous)`,
			);
		}
		const runId = String(result.rows[0].run_id);
		if (this.inFlight.has(runId)) {
			throw new RunGoldenRecomputeConflictError(runId);
		}
		this.inFlight.add(runId);
		try {
			const derived = await this.derive({
				runId,
				probeId: String(result.rows[0].probe_id),
			});
			if (derived.status !== "ok") {
				throw new RuntimeValidationError(derived.message);
			}
			return { runId };
		} finally {
			this.inFlight.delete(runId);
		}
	}
}

export class UiRunController {
	private readonly client: Client;
	private readonly cwd: string;
	private readonly dbUrl?: string;
	private readonly now: () => Date;
	private readonly spawnProcess: (
		invocation: PlatformInvocation,
	) => ChildProcess;
	private readonly registryPath: string;
	private readonly verifyCommand: boolean;
	private entries: ProcessEntry[];
	private reconcilePromise?: Promise<void>;
	private timer?: NodeJS.Timeout;

	constructor(options: UiRunControllerOptions) {
		this.client = options.client;
		this.cwd = options.cwd ?? process.cwd();
		this.dbUrl = options.dbUrl;
		this.now = options.now ?? (() => new Date());
		this.registryPath = path.join(this.cwd, ".aqven", "ui-processes.json");
		this.verifyCommand = options.spawnProcess === undefined;
		this.spawnProcess = options.spawnProcess ?? this.spawnDetached;
		this.entries = this.readEntries();
	}

	private readEntries(): ProcessEntry[] {
		try {
			const parsed = JSON.parse(readFileSync(this.registryPath, "utf8")) as {
				entries?: ProcessEntry[];
			};
			return Array.isArray(parsed.entries) ? parsed.entries : [];
		} catch {
			return [];
		}
	}

	private saveEntries(): void {
		mkdirSync(path.dirname(this.registryPath), { recursive: true });
		const temporary = `${this.registryPath}.${process.pid}.tmp`;
		writeFileSync(
			temporary,
			`${JSON.stringify({ version: 1, entries: this.entries }, null, 2)}\n`,
			{ mode: 0o600 },
		);
		renameSync(temporary, this.registryPath);
	}

	private spawnDetached = (invocation: PlatformInvocation): ChildProcess => {
		mkdirSync(path.join(this.cwd, ".aqven"), { recursive: true });
		const logPath = path.join(this.cwd, ".aqven", "ui-runs.log");
		const log = openSync(logPath, "a", 0o600);
		chmodSync(logPath, 0o600);
		try {
			const child = spawn(invocation.command, invocation.args, {
				cwd: invocation.cwd,
				detached: true,
				env: process.env,
				stdio: ["ignore", log, log],
			});
			// Launch evidence (battle 2026-11-25: rep 3 of matrix 2200 died
			// silently with no pid/args record): every detached launch logs its
			// pid + full invocation BEFORE the child can die, so a later death
			// investigation has the exact process identity and arg list.
			writeSync(
				log,
				`[ui-launch ${new Date().toISOString()}] pid=${child.pid ?? "?"} command=${invocation.command} args=${JSON.stringify(invocation.args)}\n`,
			);
			child.unref();
			return child;
		} finally {
			closeSync(log);
		}
	};

	private launch(action: PlatformAction): UiLaunchHandle {
		const launchId = randomUUID();
		const invocation = buildPlatformInvocation({
			cwd: this.cwd,
			launchId,
			action,
		});
		const launchedAt = this.now().toISOString();
		const child = this.spawnProcess(invocation);
		if (!child.pid) {
			throw new RuntimeValidationError("Unable to start platform process");
		}
		const observation = observeProcess(child.pid);
		this.entries.push({
			pid: child.pid,
			launchedAt,
			startSignature: observation.signature,
			launchId,
			expectedCommand: this.verifyCommand
				? [invocation.command, ...invocation.args].join(" ")
				: undefined,
			action,
			paused: false,
			audited: false,
		});
		this.saveEntries();
		return { pid: child.pid, launchId };
	}

	private async requireDoneSmoke(input: {
		probeId: string;
		probeHash: string;
		dataset: string;
	}): Promise<void> {
		const smoke = await this.client.execute({
			sql: `SELECT run_id FROM runs
			      WHERE probe_id = ? AND probe_hash = ? AND dataset_ref = ?
			        AND kind = 'smoke' AND status = 'done' LIMIT 1`,
			args: [input.probeId, input.probeHash, input.dataset],
		});
		if (smoke.rows.length === 0) {
			throw new RuntimeValidationError(
				"Full run requires a done smoke for the current probe_hash and selected dataset",
			);
		}
	}

	private async acceptLatestSmoke(
		input: {
			probeId: string;
			probeHash: string;
			dataset: string;
			rationale?: string;
		},
		action: "full" | "stability",
	): Promise<string> {
		const review = await readSmokeReviewState(this.client, input);
		if (!review.latest || review.latest.status !== "done") {
			throw new RuntimeValidationError(
				"Latest smoke is not done; review a completed smoke before Full/Stability",
			);
		}
		const journal = new Journal(this.client);
		// Acceptance ENTITY (owner §8.5): the gate reads this record; the
		// event below stays as the append-only audit trail.
		await journal.recordAcceptance({
			probeId: input.probeId,
			probeHash: input.probeHash,
			datasetRef: input.dataset,
			smokeRunId: review.latest.runId,
			reviewer: "owner",
			rationale:
				input.rationale ??
				`UI confirm: latest smoke reviewed and accepted for ${action}`,
		});
		await journal.emit(review.latest.runId, "ui_smoke_accepted", {
			probeId: input.probeId,
			probeHash: input.probeHash,
			dataset: input.dataset,
			action,
		});
		return review.latest.runId;
	}

	async launchRun(input: {
		probeId: string;
		probeHash: string;
		kind: RunKind;
		dataset: string;
		smokeLimit?: number;
		confirm?: boolean;
		rationale?: string;
		options?: LaunchOptions;
	}): Promise<UiLaunchHandle> {
		let confirmedSmokeRunId: string | undefined;
		if (input.kind === "full") {
			await this.requireDoneSmoke(input);
			const review = await readSmokeReviewState(this.client, input);
			if (input.confirm === true) {
				confirmedSmokeRunId = await this.acceptLatestSmoke(input, "full");
			} else if (!review.accepted) {
				throw new RuntimeValidationError(
					"Full requires explicit confirmation after the owner reviewed the latest smoke",
				);
			} else {
				confirmedSmokeRunId = review.latest?.runId;
			}
		}
		return this.launch({
			type: "run",
			probeId: input.probeId,
			kind: input.kind,
			dataset: input.dataset,
			smokeLimit: input.smokeLimit,
			confirmedSmokeRunId,
			options: input.options,
		});
	}

	/** API launch path (gap #14, §8.5): stabilize gated by an EXISTING owner
	 *  acceptance record — reads the entity, never writes one (acceptance is
	 *  the owner's personal decision via POST /accept, not a launch side
	 *  effect). Refuses when the latest smoke is not accepted. */
	async launchStabilityWithAcceptance(input: {
		probeId: string;
		probeHash: string;
		dataset: string;
		n: number;
		options?: LaunchOptions;
	}): Promise<UiLaunchHandle> {
		await this.requireDoneSmoke(input);
		const review = await readSmokeReviewState(this.client, input);
		if (!review.accepted) {
			throw new RuntimeValidationError(
				"Stability requires owner acceptance of the latest smoke (§8.5); record it via POST /api/probes/:id/accept first",
			);
		}
		return this.launch({
			type: "stabilize",
			probeId: input.probeId,
			dataset: input.dataset,
			n: input.n,
			confirmedSmokeRunId: review.latest?.runId,
			options: input.options,
		});
	}

	async launchStability(input: {
		probeId: string;
		probeHash: string;
		dataset: string;
		n: number;
		confirm?: boolean;
		rationale?: string;
	}): Promise<UiLaunchHandle> {
		await this.requireDoneSmoke(input);
		if (input.confirm !== true) {
			throw new RuntimeValidationError(
				"Stability requires explicit confirmation on every launch",
			);
		}
		const confirmedSmokeRunId = await this.acceptLatestSmoke(
			input,
			"stability",
		);
		return this.launch({
			type: "stabilize",
			probeId: input.probeId,
			dataset: input.dataset,
			n: input.n,
			confirmedSmokeRunId,
		});
	}

	private async resolveRun(runId: string): Promise<UiRunReference> {
		assertRunIdInput(runId);
		const result = await this.client.execute({
			sql: `SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref, matrix_id, workflow_execution_id, started_at
			      FROM runs WHERE run_id = ? OR run_id LIKE ? ORDER BY started_at DESC`,
			args: [runId, `${runId}%`],
		});
		if (result.rows.length !== 1) {
			throw new RuntimeValidationError(
				`Run "${runId}" not found (or ambiguous)`,
			);
		}
		return result.rows[0] as unknown as UiRunReference;
	}

	async resume(runId: string, restart: boolean): Promise<UiLaunchHandle> {
		const run = await this.resolveRun(runId);
		const status = String(run.status);
		const durableState = await readDurableReplayState(this.client, run);
		if (restart) {
			const control = this.view(run);
			if (
				(status !== "running" &&
					status !== "evaluating" &&
					status !== "aborted") ||
				control.ownership !== "ui" ||
				control.alive ||
				durableState !== "running"
			) {
				throw new RuntimeValidationError(
					"Restart requires an orphaned running/evaluating/aborted run, a dead UI-owned process, and a running durable checkpoint",
				);
			}
		} else {
			if (status !== "error" && status !== "aborted") {
				throw new RuntimeValidationError(
					`Run ${String(run.run_id)} is ${status}; Resume is unavailable`,
				);
			}
			if (durableState === "missing") {
				throw new RuntimeValidationError(
					"Run has no durable workflow state; Resume is unavailable",
				);
			}
			if (durableState === "running") {
				throw new RuntimeValidationError(
					"The source durable execution is running; use Restart for crash recovery",
				);
			}
		}
		return this.launch({
			type: "resume",
			runId: String(run.run_id),
			restart,
		});
	}

	async replay(runId: string, stepId: string): Promise<UiLaunchHandle> {
		const run = await this.resolveRun(runId);
		if (!stepId || stepId.length > 512) {
			throw new RuntimeValidationError("Replay requires a valid stepId");
		}
		const [step, definition, durableState] = await Promise.all([
			this.client.execute({
				sql: "SELECT status FROM steps WHERE run_id = ? AND step_id = ?",
				args: [String(run.run_id), stepId],
			}),
			this.client.execute({
				sql: "SELECT graph_json FROM definitions WHERE hash = ?",
				args: [String(run.probe_hash)],
			}),
			readDurableReplayState(this.client, run),
		]);
		let graph: { nodes?: Array<{ id?: unknown }> } | undefined;
		try {
			graph = JSON.parse(String(definition.rows[0]?.graph_json ?? "null")) as
				| { nodes?: Array<{ id?: unknown }> }
				| undefined;
		} catch {
			graph = undefined;
		}
		const reason = replayDisabledReason({
			graphAvailable: Array.isArray(graph?.nodes),
			topLevel: Boolean(graph?.nodes?.some((node) => node.id === stepId)),
			stepFailed: step.rows.length === 1 && step.rows[0]?.status === "error",
			durableState,
			runStatus: String(run.status),
		});
		if (reason) throw new RuntimeValidationError(reason);
		return this.launch({
			type: "replay",
			runId: String(run.run_id),
			stepId,
		});
	}

	async resumeMatrix(runId: string): Promise<void> {
		const run = await this.resolveRun(runId);
		if (!run.matrix_id) {
			throw new RuntimeValidationError("Run does not belong to a matrix");
		}
		const failed = await this.client.execute({
			sql: "SELECT run_id FROM runs WHERE matrix_id = ? AND status = 'error' ORDER BY started_at",
			args: [String(run.matrix_id)],
		});
		for (const row of failed.rows) {
			await this.resume(String(row.run_id), false);
		}
	}

	private entryForRun(run: UiRunReference): ProcessEntry | undefined {
		const runId = String(run.run_id);
		const matrixId = run.matrix_id ? String(run.matrix_id) : undefined;
		return [...this.entries]
			.sort((a, b) => b.launchedAt.localeCompare(a.launchedAt))
			.find(
				(entry) =>
					entry.runId === runId ||
					(entry.action.type === "stabilize" &&
						entry.matrixId !== undefined &&
						entry.matrixId === matrixId),
			);
	}

	view(run: UiRunReference): UiRunControl {
		const entry = this.entryForRun(run);
		if (!entry) return { ownership: "external" };
		const observation = observeProcess(entry.pid);
		const ownedProcess =
			observation.signature !== "" &&
			observation.signature === entry.startSignature &&
			(entry.expectedCommand === undefined ||
				observation.command === entry.expectedCommand);
		return {
			ownership: "ui",
			pid: entry.pid,
			alive: ownedProcess && observation.alive,
			paused: ownedProcess && (entry.paused || observation.paused),
		};
	}

	private async ownedLiveProcess(
		runId: string,
		allowAborted = false,
	): Promise<{
		run: UiRunReference;
		entry: ProcessEntry;
	}> {
		assertRunIdInput(runId);
		const result = await this.client.execute({
			sql: `SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref, matrix_id, workflow_execution_id, started_at
			      FROM runs WHERE run_id = ? OR run_id LIKE ? ORDER BY started_at DESC`,
			args: [runId, `${runId}%`],
		});
		if (result.rows.length !== 1) {
			throw new RuntimeValidationError(
				`Run "${runId}" not found (or ambiguous)`,
			);
		}
		const run = result.rows[0] as unknown as UiRunReference;
		if (
			run.status !== "running" &&
			run.status !== "evaluating" &&
			!(allowAborted && run.status === "aborted")
		) {
			throw new RuntimeValidationError(
				`Run ${String(run.run_id)} is not running; process control refused`,
			);
		}
		const entry = this.entryForRun(run);
		if (!entry) {
			throw new RuntimeValidationError(
				`Run ${String(run.run_id)} was started outside the UI; process control is unavailable`,
			);
		}
		const observation = observeProcess(entry.pid);
		if (
			!observation.alive ||
			observation.signature === "" ||
			observation.signature !== entry.startSignature ||
			(entry.expectedCommand !== undefined &&
				observation.command !== entry.expectedCommand)
		) {
			throw new RuntimeValidationError(
				`Run ${String(run.run_id)} has no live UI-owned process; use Restart instead`,
			);
		}
		return { run, entry };
	}

	async pause(runId: string): Promise<void> {
		const { run, entry } = await this.ownedLiveProcess(runId);
		process.kill(entry.pid, "SIGSTOP");
		entry.paused = true;
		this.saveEntries();
		await new Journal(this.client).emit(String(run.run_id), "ui_run_paused", {
			pid: entry.pid,
		});
	}

	async unpause(runId: string): Promise<void> {
		const { run, entry } = await this.ownedLiveProcess(runId);
		process.kill(entry.pid, "SIGCONT");
		entry.paused = false;
		this.saveEntries();
		await new Journal(this.client).emit(String(run.run_id), "ui_run_unpaused", {
			pid: entry.pid,
		});
	}

	async stop(runId: string): Promise<void> {
		const { run, entry } = await this.ownedLiveProcess(runId, true);
		if (entry.paused || observeProcess(entry.pid).paused) {
			process.kill(entry.pid, "SIGCONT");
			entry.paused = false;
		}
		process.kill(entry.pid, "SIGTERM");
		this.saveEntries();
		await new Journal(this.client).emit(String(run.run_id), "ui_run_stop", {
			pid: entry.pid,
		});
		const id = String(run.run_id);
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline && observeProcess(entry.pid).alive) {
			await sleep(100);
		}
		if (observeProcess(entry.pid).alive) {
			process.kill(entry.pid, "SIGKILL");
			for (let attempt = 0; attempt < 10; attempt += 1) {
				if (!observeProcess(entry.pid).alive) break;
				await sleep(50);
			}
		}
		await this.finalizeStoppedRun(id);
	}

	private async finalizeStoppedRun(id: string): Promise<void> {
		const current = await this.client.execute({
			sql: "SELECT status FROM runs WHERE run_id = ?",
			args: [id],
		});
		const status = String(current.rows[0]?.status ?? "");
		if (
			status !== "running" &&
			status !== "evaluating" &&
			status !== "aborted"
		) {
			return;
		}
		await executeJournalCommand(
			"finalize",
			{
				positionals: ["finalize", id],
				flags: new Map([
					["--orphaned", "true"],
					["--reason", "stopped from UI; process did not finalize cleanly"],
					["--status", "aborted"],
					["--yes", "true"],
				]),
			},
			{ dbUrl: this.dbUrl, log: () => {}, error: () => {} },
		);
	}

	async stopMatrix(runId: string): Promise<void> {
		const run = await this.resolveRun(runId);
		if (!run.matrix_id) {
			throw new RuntimeValidationError("Run does not belong to a matrix");
		}
		const running = await this.client.execute({
			sql: `SELECT run_id, probe_id, probe_hash, kind, status, dataset_ref, matrix_id, workflow_execution_id, started_at
			      FROM runs WHERE matrix_id = ? AND status IN ('running', 'evaluating')
			      ORDER BY started_at`,
			args: [String(run.matrix_id)],
		});
		const byPid = new Map<number, string[]>();
		for (const row of running.rows) {
			const candidate = row as unknown as UiRunReference;
			const control = this.view(candidate);
			if (control.ownership !== "ui" || !control.alive) {
				throw new RuntimeValidationError(
					`Stop all refused: run ${String(candidate.run_id)} is external or has no live UI-owned process`,
				);
			}
			const ids = byPid.get(control.pid) ?? [];
			ids.push(String(candidate.run_id));
			byPid.set(control.pid, ids);
		}
		for (const ids of byPid.values()) {
			await this.stop(ids[0]);
			for (const id of ids.slice(1)) await this.finalizeStoppedRun(id);
		}
	}

	reconcile(): Promise<void> {
		if (this.reconcilePromise) return this.reconcilePromise;
		this.reconcilePromise = this.reconcileNow().finally(() => {
			this.reconcilePromise = undefined;
		});
		return this.reconcilePromise;
	}

	start(): void {
		if (this.timer) return;
		void this.reconcile().catch((error) =>
			console.error("[ui-actions]", error),
		);
		this.timer = setInterval(() => {
			void this.reconcile().catch((error) =>
				console.error("[ui-actions]", error),
			);
		}, 500);
		this.timer.unref();
	}

	private async reconcileNow(): Promise<void> {
		const journal = new Journal(this.client);
		let changed = false;
		for (const entry of this.entries) {
			if (!entry.runId) {
				if (entry.action.type === "resume" && entry.action.restart) {
					entry.runId = entry.action.runId;
				} else {
					const run = await this.findLaunchedRun(entry);
					if (run) {
						entry.runId = String(run.run_id);
						if (entry.action.type === "stabilize") {
							entry.matrixId = String(run.matrix_id);
						}
					}
				}
				changed = true;
			}
			if (entry.runId && !entry.audited) {
				await this.emitLaunchAudit(journal, entry);
				entry.audited = true;
				changed = true;
			}
		}
		if (changed) this.saveEntries();
		// Orphan reconcile (battle 2026-11-25): a running run whose registry
		// pid is PROVABLY dead settles as aborted («process died») — never a
		// fake done, and never while live-owner evidence exists.
		await settleOrphanedRuns({
			client: this.client,
			dbUrl: this.dbUrl,
			cwd: this.cwd,
		});
	}

	private async findLaunchedRun(
		entry: ProcessEntry,
	): Promise<Record<string, unknown> | undefined> {
		const action = entry.action;
		if (entry.launchId) {
			const marked = await this.client.execute({
				sql: `SELECT r.run_id, r.matrix_id FROM runs r
				      JOIN run_events e ON e.run_id = r.run_id
				      WHERE e.type = 'ui_process_launch'
				        AND json_extract(e.payload_json, '$.launchId') = ?
				      ORDER BY r.started_at ASC LIMIT 1`,
				args: [entry.launchId],
			});
			return marked.rows[0] as Record<string, unknown> | undefined;
		}
		const result =
			action.type === "resume" || action.type === "replay"
				? await this.client.execute({
						sql: `SELECT run_id, matrix_id FROM runs
						      WHERE resumed_from = ? AND started_at >= ?
						      ORDER BY started_at ASC LIMIT 1`,
						args: [action.runId, entry.launchedAt],
					})
				: await this.client.execute({
						sql: `SELECT run_id, matrix_id, kind, dataset_ref FROM runs
						      WHERE probe_id = ? AND dataset_ref = ? AND started_at >= ?
						      ORDER BY started_at ASC`,
						args: [action.probeId, action.dataset, entry.launchedAt],
					});
		const claimed = new Set(
			this.entries
				.filter((candidate) => candidate !== entry)
				.map((candidate) => candidate.runId)
				.filter(Boolean),
		);
		return result.rows.find((row) => {
			if (claimed.has(String(row.run_id))) return false;
			if (action.type === "run" && row.kind !== action.kind) return false;
			if (action.type === "stabilize" && !row.matrix_id) return false;
			return true;
		}) as Record<string, unknown> | undefined;
	}

	private async emitLaunchAudit(
		journal: Journal,
		entry: ProcessEntry,
	): Promise<void> {
		if (!entry.runId) return;
		if (entry.action.type === "run") {
			await journal.emit(entry.runId, "ui_run_launch", {
				pid: entry.pid,
				probeId: entry.action.probeId,
				kind: entry.action.kind,
				dataset: entry.action.dataset,
				...(entry.action.confirmedSmokeRunId
					? { confirmedSmokeRunId: entry.action.confirmedSmokeRunId }
					: {}),
			});
		} else if (entry.action.type === "stabilize") {
			const parallelReps = entry.action.options?.parallelReps;
			await journal.emit(entry.runId, "ui_stability_launch", {
				pid: entry.pid,
				probeId: entry.action.probeId,
				dataset: entry.action.dataset,
				n: entry.action.n,
				matrixId: entry.matrixId,
				...(entry.action.confirmedSmokeRunId
					? { confirmedSmokeRunId: entry.action.confirmedSmokeRunId }
					: {}),
				// Load profile metadata (owner @101): only a real pool launch
				// carries it — sequential audit events stay byte-identical.
				...(parallelReps !== undefined && parallelReps > 1
					? { parallelReps }
					: {}),
			});
		} else if (entry.action.type === "replay") {
			await journal.emit(entry.runId, "ui_step_replay", {
				pid: entry.pid,
				sourceRunId: entry.action.runId,
				stepId: entry.action.stepId,
			});
		} else {
			await journal.emit(entry.runId, "ui_resume_launch", {
				pid: entry.pid,
				sourceRunId: entry.action.runId,
				restart: entry.action.restart,
			});
		}
	}

	close(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
