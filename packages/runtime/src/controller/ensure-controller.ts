/**
 * Auto-Bootstrapping Singleton Controller Client (`ensureControllerRunning`),
 * Status Inspection (`readControllerStatus`), and Graceful Shutdown
 * (`stopControllerIfRunning`).
 *
 * Stampede-safe & OS-sleep-resilient startup:
 * 1. Fast-path `/internal/health` check (`4_000 ms` timeout with retry when PID is alive).
 * 2. Monotonic `performance.now()` deadlines so macOS lid-close sleep never aborts boot.
 * 3. PID + OS `startSignature` verification so post-sleep clock jumps never kill a live
 *    Controller PID and recycled OS PIDs are never signaled.
 * 4. Exclusive `openSync(controller.boot.lock, "wx")` spinlock with stale / dead-PID
 *    lock breaking so an N-way concurrent stampede spawns **exactly 1** daemon.
 */
import { spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ControllerTransport } from "@aqven/db/enums";
import type { ControllerHealthSummary } from "@aqven/shared";
import { ControllerTransportError } from "../errors";
import { isProcessAlive } from "../repositories/run-leases";
import { ControllerClient } from "./client";
import { DEFAULT_IDLE_TTL_MS } from "./daemon";
import {
	LEASE_HEALTH_CHECK_TIMEOUT_MS,
	doesHolderSignatureMatch,
	readProcessStartSignature,
} from "./lease";
import {
	type ControllerConnectionInfo,
	ensureSecureDir,
	readControllerInfo,
	removeFileQuietly,
	resolveControllerPaths,
} from "./paths";
import { resolveChildTsxExecArgs } from "./worker-host";

const BOOT_LOCK_STALE_MS = 15_000;
const DEFAULT_SPAWN_TIMEOUT_MS = 20_000;

export interface EnsureControllerOptions {
	workspaceRoot?: string;
	dbUrl?: string;
	probesDir?: string;
	transport?: ControllerTransport;
	idleTtlMs?: number;
	spawnTimeoutMs?: number;
}

export interface ControllerStatusReport {
	running: boolean;
	staleInfoFile: boolean;
	info: ControllerConnectionInfo | null;
	health: ControllerHealthSummary | null;
	logFile: string;
	infoFile: string;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isSameLiveControllerProcess(
	info: ControllerConnectionInfo,
): boolean {
	if (!isProcessAlive(info.pid)) return false;
	if (!info.startSignature) return true;
	return doesHolderSignatureMatch(info.pid, info.startSignature);
}

function resolveDaemonScriptPath(): string {
	const thisFile = fileURLToPath(import.meta.url);
	const here = path.dirname(thisFile);
	const runningFromTs = thisFile.endsWith(".ts");
	const jsCandidates = [
		path.resolve(here, "./daemon.js"),
		path.resolve(here, "./controller/daemon.js"),
		path.resolve(here, "../dist/controller/daemon.js"),
	];
	const tsCandidates = [
		path.resolve(here, "./daemon.ts"),
		path.resolve(here, "./controller/daemon.ts"),
		path.resolve(here, "../src/controller/daemon.ts"),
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
	return path.resolve(here, "./daemon.js");
}

async function tryConnectHealthy(
	infoFile: string,
	timeoutMs = LEASE_HEALTH_CHECK_TIMEOUT_MS,
	options?: { retries?: number; retryDelayMs?: number },
): Promise<{
	client: ControllerClient;
	info: ControllerConnectionInfo;
	health: ControllerHealthSummary;
} | null> {
	const info = readControllerInfo(infoFile);
	if (!info) return null;
	if (info.startSignature && isProcessAlive(info.pid)) {
		const liveSig = readProcessStartSignature(info.pid);
		if (liveSig !== null && liveSig !== info.startSignature) {
			// OS recycled the PID after an unclean shutdown — do not connect to a foreign PID.
			return null;
		}
	}

	const maxAttempts = 1 + Math.max(0, options?.retries ?? 1);
	const retryDelayMs = options?.retryDelayMs ?? 150;
	const client = ControllerClient.fromConnectionInfo(info);

	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			const health = await client.health(timeoutMs);
			if (health.controllerId === info.controllerId) {
				return { client, info, health };
			}
		} catch {
			// Retry only while the recorded controller PID is still alive on the OS
			if (attempt + 1 < maxAttempts && isSameLiveControllerProcess(info)) {
				await sleep(retryDelayMs);
				continue;
			}
		}
		break;
	}

	client.close();
	return null;
}

function tryAcquireBootLock(lockFile: string): {
	acquired: boolean;
	release: () => void;
} {
	try {
		const fd = openSync(lockFile, "wx", 0o600);
		try {
			writeSync(
				fd,
				JSON.stringify({
					pid: process.pid,
					startSignature: readProcessStartSignature(process.pid),
					createdAt: Date.now(),
				}),
			);
		} finally {
			closeSync(fd);
		}
		return {
			acquired: true,
			release: () => removeFileQuietly(lockFile),
		};
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EEXIST") throw err;

		// Check if the existing boot lock belongs to a dead/recycled PID or is stale.
		try {
			const raw = JSON.parse(readFileSync(lockFile, "utf8")) as {
				pid?: number;
				startSignature?: string | null;
				createdAt?: number;
			};
			const holderAlive =
				typeof raw.pid === "number"
					? isProcessAlive(raw.pid) &&
						(!raw.startSignature ||
							doesHolderSignatureMatch(raw.pid, raw.startSignature))
					: false;
			const ageMs =
				typeof raw.createdAt === "number"
					? Date.now() - raw.createdAt
					: BOOT_LOCK_STALE_MS + 1;
			if (!holderAlive || ageMs > BOOT_LOCK_STALE_MS) {
				removeFileQuietly(lockFile);
			}
		} catch {
			// Malformed or concurrently unlinked lock — let caller retry on next spin
		}
		return { acquired: false, release: () => {} };
	}
}

function spawnDetachedControllerProcess(options: {
	workspaceRoot: string;
	dbUrl: string;
	logFile: string;
	idleTtlMs: number;
	probesDir?: string;
	forceTakeover?: boolean;
}): void {
	const daemonPath = resolveDaemonScriptPath();
	const execArgs = resolveChildTsxExecArgs(daemonPath);
	const daemonArgs = [
		...execArgs,
		daemonPath,
		"--workspace-root",
		options.workspaceRoot,
		"--db-url",
		options.dbUrl,
		"--idle-ttl-ms",
		String(options.idleTtlMs),
		...(options.probesDir ? ["--probes-dir", options.probesDir] : []),
		...(options.forceTakeover ? ["--force-takeover"] : []),
	];

	ensureSecureDir(path.dirname(options.logFile));
	const logFd = openSync(options.logFile, "a", 0o600);
	try {
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			AQVEN_WORKSPACE_ROOT: options.workspaceRoot,
			AQVEN_DB_URL: options.dbUrl,
			PLATFORM_DB_URL: options.dbUrl,
			...(options.probesDir ? { PROBE_DIR: options.probesDir } : {}),
		};
		childEnv.NODE_TEST_CONTEXT = undefined;

		const child = spawn(process.execPath, daemonArgs, {
			cwd: options.workspaceRoot,
			env: childEnv,
			detached: true,
			stdio: ["ignore", logFd, logFd],
		});
		child.unref();
	} finally {
		closeSync(logFd);
	}
}

export async function ensureControllerRunning(
	options: EnsureControllerOptions = {},
): Promise<ControllerClient> {
	const paths = resolveControllerPaths({
		workspaceRoot: options.workspaceRoot,
		dbUrl: options.dbUrl,
		transport: options.transport,
	});

	// 1. Fast path (~0.5 ms when warm; 4_000 ms timeout + retry across sleep/wake)
	const fast = await tryConnectHealthy(
		paths.infoFile,
		LEASE_HEALTH_CHECK_TIMEOUT_MS,
		{ retries: 1, retryDelayMs: 150 },
	);
	if (fast) return fast.client;

	ensureSecureDir(paths.aqvenDir);
	const deadlineMono =
		performance.now() + (options.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS);

	while (performance.now() < deadlineMono) {
		const recheck = await tryConnectHealthy(
			paths.infoFile,
			LEASE_HEALTH_CHECK_TIMEOUT_MS,
			{ retries: 1, retryDelayMs: 150 },
		);
		if (recheck) return recheck.client;

		const lock = tryAcquireBootLock(paths.bootLockFile);
		if (lock.acquired) {
			try {
				const underLock = await tryConnectHealthy(
					paths.infoFile,
					LEASE_HEALTH_CHECK_TIMEOUT_MS,
					{ retries: 2, retryDelayMs: 250 },
				);
				if (underLock) return underLock.client;

				const staleInfo = readControllerInfo(paths.infoFile);
				let forceTakeover = false;
				if (staleInfo) {
					if (!isSameLiveControllerProcess(staleInfo)) {
						// Dead or OS-recycled PID: never signal a recycled PID, just unlink stale files
						removeFileQuietly(paths.infoFile);
						if (staleInfo.transport === "unix") {
							removeFileQuietly(staleInfo.endpoint);
						}
					} else {
						// Matching live Controller PID survived OS sleep: give it one more 4s grace check
						// before concluding its transport socket is permanently wedged.
						const postWakeCheck = await tryConnectHealthy(
							paths.infoFile,
							LEASE_HEALTH_CHECK_TIMEOUT_MS,
							{ retries: 1, retryDelayMs: 250 },
						);
						if (postWakeCheck) return postWakeCheck.client;
						// Socket genuinely wedged after 4 consecutive 4_000 ms health checks:
						forceTakeover = true;
						await stopControllerIfRunning(options);
					}
				}

				spawnDetachedControllerProcess({
					workspaceRoot: paths.workspaceRoot,
					dbUrl: paths.dbUrl,
					logFile: paths.logFile,
					idleTtlMs: options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
					probesDir: options.probesDir,
					forceTakeover,
				});

				while (performance.now() < deadlineMono) {
					await sleep(25);
					const booted = await tryConnectHealthy(
						paths.infoFile,
						LEASE_HEALTH_CHECK_TIMEOUT_MS,
						{ retries: 0 },
					);
					if (booted) return booted.client;
				}
			} finally {
				lock.release();
			}
			break;
		}

		// Another process currently holds the boot lock — wait for it to finish booting.
		await sleep(30);
	}

	throw new ControllerTransportError(
		`Timed out waiting for AQVEN controller daemon to start at ${paths.aqvenDir} (check ${paths.logFile})`,
	);
}

export async function readControllerStatus(
	options: EnsureControllerOptions & {
		healthTimeoutMs?: number;
		healthRetries?: number;
	} = {},
): Promise<ControllerStatusReport> {
	const paths = resolveControllerPaths({
		workspaceRoot: options.workspaceRoot,
		dbUrl: options.dbUrl,
		transport: options.transport,
	});
	const info = readControllerInfo(paths.infoFile);
	if (!info) {
		return {
			running: false,
			staleInfoFile: false,
			info: null,
			health: null,
			logFile: paths.logFile,
			infoFile: paths.infoFile,
		};
	}

	const connected = await tryConnectHealthy(
		paths.infoFile,
		options.healthTimeoutMs ?? LEASE_HEALTH_CHECK_TIMEOUT_MS,
		{ retries: options.healthRetries ?? 1, retryDelayMs: 150 },
	);
	if (connected) {
		connected.client.close();
		return {
			running: true,
			staleInfoFile: false,
			info: connected.info,
			health: connected.health,
			logFile: paths.logFile,
			infoFile: paths.infoFile,
		};
	}

	return {
		running: false,
		staleInfoFile: true,
		info,
		health: null,
		logFile: paths.logFile,
		infoFile: paths.infoFile,
	};
}

export async function stopControllerIfRunning(
	options: EnsureControllerOptions & { timeoutMs?: number } = {},
): Promise<{ stopped: boolean; pid: number | null; wasStale: boolean }> {
	const paths = resolveControllerPaths({
		workspaceRoot: options.workspaceRoot,
		dbUrl: options.dbUrl,
		transport: options.transport,
	});
	const info = readControllerInfo(paths.infoFile);
	if (!info) {
		return { stopped: false, pid: null, wasStale: false };
	}

	const client = ControllerClient.fromConnectionInfo(info);
	let rpcAccepted = false;
	try {
		await client.shutdown();
		rpcAccepted = true;
	} catch {
		// Unreachable socket — check if PID is still the same live controller process
	} finally {
		client.close();
	}

	if (!rpcAccepted) {
		if (isSameLiveControllerProcess(info)) {
			try {
				process.kill(info.pid, "SIGTERM");
			} catch {
				// Already exited
			}
		} else {
			removeFileQuietly(paths.infoFile);
			if (info.transport === "unix") removeFileQuietly(info.endpoint);
			return { stopped: false, pid: info.pid, wasStale: true };
		}
	}

	const deadlineMono = performance.now() + (options.timeoutMs ?? 5_000);
	while (performance.now() < deadlineMono) {
		const alive = isSameLiveControllerProcess(info);
		if (!alive && !existsSync(paths.infoFile)) {
			return { stopped: true, pid: info.pid, wasStale: false };
		}
		if (!alive) {
			removeFileQuietly(paths.infoFile);
			if (info.transport === "unix") removeFileQuietly(info.endpoint);
			return { stopped: true, pid: info.pid, wasStale: false };
		}
		await sleep(25);
	}

	if (isSameLiveControllerProcess(info)) {
		try {
			process.kill(info.pid, "SIGKILL");
		} catch {
			// Ignore
		}
		const killDeadlineMono = performance.now() + 1_000;
		while (
			performance.now() < killDeadlineMono &&
			isSameLiveControllerProcess(info)
		) {
			await sleep(20);
		}
	}
	removeFileQuietly(paths.infoFile);
	if (info.transport === "unix") removeFileQuietly(info.endpoint);
	return { stopped: true, pid: info.pid, wasStale: false };
}
