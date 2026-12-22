/**
 * Isolated Worker Pod Supervisor (`WorkerHost`).
 *
 * Spawns ephemeral `child_process` Worker Pods (`../worker/entry.ts` in source
 * mode or `../worker/entry.js` in compiled `dist/`), never `tsx watch`.
 * Connects Node IPC + stdout/stderr line streaming, observes `child.on("exit")`
 * in `<1 ms`, and executes graceful `abort` IPC -> `SIGTERM` -> `1500 ms` -> `SIGKILL`
 * pod termination.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
	ControllerToWorkerIpcMessage,
	WorkerToControllerIpcMessage,
} from "../ports/controller-port";

export const DEFAULT_STOP_GRACE_MS = 5_000;

export interface WorkerExitEvent {
	jobId: string;
	workerId: string;
	attemptSeq?: number;
	pid: number;
	code: number | null;
	signal: NodeJS.Signals | null;
}

export interface SpawnWorkerOptions {
	jobId: string;
	attemptSeq?: number;
	codeGeneration: number;
	controllerEndpointWire: string;
	authToken: string;
	dbUrl: string;
	workspaceRoot: string;
	probesDir?: string;
}

export interface ManagedWorkerPod {
	jobId: string;
	workerId: string;
	attemptSeq?: number;
	pid: number;
	codeGeneration: number;
	child: ChildProcess;
	spawnedAt: number;
	spawnedAtMono: number;
	exitPromise: Promise<WorkerExitEvent>;
}

export interface WorkerHostCallbacks {
	onWorkerMessage?: (message: WorkerToControllerIpcMessage) => void;
	onWorkerExit?: (event: WorkerExitEvent) => void;
	onWorkerLog?: (
		jobId: string,
		workerId: string,
		stream: "stdout" | "stderr",
		line: string,
	) => void;
}

export const DEFAULT_WORKER_MAX_OLD_SPACE_MB = 8_192;

export function resolveChildTsxExecArgs(entryPath: string): string[] {
	const isTsSource = entryPath.endsWith(".ts");
	const args: string[] = [];

	const hasExplicitHeapCeiling =
		process.execArgv.some((arg) => arg.startsWith("--max-old-space-size")) ||
		(process.env.NODE_OPTIONS ?? "").includes("--max-old-space-size");
	if (!hasExplicitHeapCeiling) {
		args.push(`--max-old-space-size=${DEFAULT_WORKER_MAX_OLD_SPACE_MB}`);
	}

	if (isTsSource || process.execArgv.includes("--conditions=@aqven/source")) {
		args.push("--conditions=@aqven/source");
	}

	// Always register tsx so user probes/<name>/probe.ts & aqven.config.ts load cleanly
	// in both ESM ("type": "module") and CJS workspaces, while stripping any `watch` or `--inspect` flags.
	const req = createRequire(import.meta.url);
	try {
		const tsxLoader = req.resolve("tsx");
		args.push("--import", tsxLoader);
	} catch {
		args.push("--import", "tsx");
	}

	return args;
}

export function resolveWorkerEntryPath(): string {
	const thisFile = fileURLToPath(import.meta.url);
	const here = path.dirname(thisFile);
	const runningFromTs = thisFile.endsWith(".ts");
	const jsCandidates = [
		path.resolve(here, "../worker/entry.js"),
		path.resolve(here, "./worker/entry.js"),
		path.resolve(here, "../dist/worker/entry.js"),
	];
	const tsCandidates = [
		path.resolve(here, "../worker/entry.ts"),
		path.resolve(here, "./worker/entry.ts"),
		path.resolve(here, "../src/worker/entry.ts"),
	];
	if (!runningFromTs) {
		for (const candidate of jsCandidates) {
			if (existsSync(candidate)) return candidate;
		}
	}
	for (const candidate of tsCandidates) {
		if (existsSync(candidate)) return candidate;
	}
	for (const candidate of jsCandidates) {
		if (existsSync(candidate)) return candidate;
	}
	return path.resolve(here, "../worker/entry.js");
}

function isWorkerIpcMessage(raw: unknown): raw is WorkerToControllerIpcMessage {
	if (!raw || typeof raw !== "object") return false;
	const msg = raw as { type?: unknown; workerId?: unknown; jobId?: unknown };
	return (
		(msg.type === "heartbeat" ||
			msg.type === "run_bound" ||
			msg.type === "completed") &&
		typeof msg.workerId === "string" &&
		typeof msg.jobId === "string"
	);
}

export class WorkerHost {
	private readonly pods = new Map<string, ManagedWorkerPod>();

	constructor(private readonly callbacks: WorkerHostCallbacks = {}) {}

	activeCount(): number {
		return this.pods.size;
	}

	getPod(jobId: string): ManagedWorkerPod | undefined {
		return this.pods.get(jobId);
	}

	isAlive(jobId: string): boolean {
		const pod = this.pods.get(jobId);
		return Boolean(
			pod && pod.child.exitCode === null && pod.child.signalCode === null,
		);
	}

	spawnWorker(options: SpawnWorkerOptions): ManagedWorkerPod {
		const existing = this.pods.get(options.jobId);
		if (
			existing &&
			this.isAlive(options.jobId) &&
			(options.attemptSeq === undefined ||
				existing.attemptSeq === options.attemptSeq)
		) {
			return existing;
		}
		if (existing) {
			this.pods.delete(options.jobId);
			if (
				existing.child.exitCode === null &&
				existing.child.signalCode === null
			) {
				try {
					existing.child.kill("SIGTERM");
				} catch {
					// Already exiting
				}
			}
		}

		const workerId = `wrk-${randomUUID()}`;
		const entryPath = resolveWorkerEntryPath();
		const execArgs = resolveChildTsxExecArgs(entryPath);

		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			AQVEN_CONTROLLER_ENDPOINT: options.controllerEndpointWire,
			AQVEN_CONTROLLER_TOKEN: options.authToken,
			AQVEN_WORKER_ID: workerId,
			AQVEN_JOB_ID: options.jobId,
			...(options.attemptSeq !== undefined
				? { AQVEN_JOB_ATTEMPT: String(options.attemptSeq) }
				: {}),
			AQVEN_DB_URL: options.dbUrl,
			PLATFORM_DB_URL: options.dbUrl,
			AQVEN_WORKSPACE_ROOT: options.workspaceRoot,
			AQVEN_CODE_GENERATION: String(options.codeGeneration),
			...(options.probesDir ? { PROBE_DIR: options.probesDir } : {}),
		};
		childEnv.NODE_TEST_CONTEXT = undefined;

		const child = spawn(process.execPath, [...execArgs, entryPath], {
			cwd: options.workspaceRoot,
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});

		const pid = child.pid ?? 0;

		if (child.stdout) {
			const rl = createInterface({ input: child.stdout });
			rl.on("line", (line) => {
				this.callbacks.onWorkerLog?.(options.jobId, workerId, "stdout", line);
			});
		}
		if (child.stderr) {
			const rl = createInterface({ input: child.stderr });
			rl.on("line", (line) => {
				this.callbacks.onWorkerLog?.(options.jobId, workerId, "stderr", line);
			});
		}

		child.on("message", (raw: unknown) => {
			if (isWorkerIpcMessage(raw)) {
				this.callbacks.onWorkerMessage?.(raw);
			}
		});

		const exitPromise = new Promise<WorkerExitEvent>((resolve) => {
			let settled = false;
			const finish = (code: number | null, signal: NodeJS.Signals | null) => {
				if (settled) return;
				settled = true;
				const current = this.pods.get(options.jobId);
				if (current?.workerId === workerId) {
					this.pods.delete(options.jobId);
				}
				const event: WorkerExitEvent = {
					jobId: options.jobId,
					workerId,
					...(options.attemptSeq !== undefined
						? { attemptSeq: options.attemptSeq }
						: {}),
					pid,
					code,
					signal,
				};
				this.callbacks.onWorkerExit?.(event);
				resolve(event);
			};

			child.once("exit", (code, signal) => finish(code, signal));
			child.once("error", () => finish(1, null));
		});

		const managed: ManagedWorkerPod = {
			jobId: options.jobId,
			workerId,
			...(options.attemptSeq !== undefined
				? { attemptSeq: options.attemptSeq }
				: {}),
			pid,
			codeGeneration: options.codeGeneration,
			child,
			spawnedAt: Date.now(),
			spawnedAtMono: performance.now(),
			exitPromise,
		};
		this.pods.set(options.jobId, managed);
		return managed;
	}

	sendToWorker(jobId: string, message: ControllerToWorkerIpcMessage): boolean {
		const pod = this.pods.get(jobId);
		if (!pod || !pod.child.connected) return false;
		try {
			pod.child.send(message);
			return true;
		} catch {
			return false;
		}
	}

	async stopWorker(
		jobId: string,
		reason = "stopped",
		graceMs = DEFAULT_STOP_GRACE_MS,
	): Promise<void> {
		const pod = this.pods.get(jobId);
		if (!pod) return;

		if (pod.child.exitCode !== null || pod.child.signalCode !== null) {
			await pod.exitPromise;
			return;
		}

		this.sendToWorker(jobId, { type: "abort", jobId, reason });

		const sigtermTimer = setTimeout(() => {
			if (pod.child.exitCode === null && pod.child.signalCode === null) {
				try {
					pod.child.kill("SIGTERM");
				} catch {
					// Already exited
				}
			}
		}, 40);
		sigtermTimer.unref?.();

		const sigkillTimer = setTimeout(
			() => {
				if (pod.child.exitCode === null && pod.child.signalCode === null) {
					try {
						pod.child.kill("SIGKILL");
					} catch {
						// Already exited
					}
				}
			},
			Math.max(50, graceMs),
		);
		sigkillTimer.unref?.();

		try {
			await pod.exitPromise;
		} finally {
			clearTimeout(sigtermTimer);
			clearTimeout(sigkillTimer);
		}
	}

	async stopAllWorkers(
		reason = "controller_shutdown",
		graceMs = DEFAULT_STOP_GRACE_MS,
	): Promise<void> {
		const activeIds = [...this.pods.keys()];
		await Promise.all(
			activeIds.map((jobId) => this.stopWorker(jobId, reason, graceMs)),
		);
	}
}
