/**
 * Auto-Bootstrapping Singleton Controller Client (`ensureControllerRunning`),
 * Status Inspection (`readControllerStatus`), and Graceful Shutdown
 * (`stopControllerIfRunning`).
 *
 * Stampede-safe startup:
 * 1. Fast-path `/internal/health` check (~0.5 ms when warm).
 * 2. Exclusive `openSync(controller.boot.lock, "wx")` spinlock with stale /
 *    dead-PID lock breaking so an N-way concurrent stampede spawns **exactly 1**
 *    detached daemon process.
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
import { isProcessAlive } from "../repositories/run-leases";
import { ControllerClient } from "./client";
import { DEFAULT_IDLE_TTL_MS } from "./daemon";
import {
	type ControllerConnectionInfo,
	ensureSecureDir,
	readControllerInfo,
	removeFileQuietly,
	resolveControllerPaths,
} from "./paths";
import { resolveChildTsxExecArgs } from "./worker-host";

const BOOT_LOCK_STALE_MS = 15_000;
const DEFAULT_SPAWN_TIMEOUT_MS = 15_000;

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
	timeoutMs = 750,
): Promise<{
	client: ControllerClient;
	info: ControllerConnectionInfo;
	health: ControllerHealthSummary;
} | null> {
	const info = readControllerInfo(infoFile);
	if (!info) return null;
	const client = ControllerClient.fromConnectionInfo(info);
	try {
		const health = await client.health(timeoutMs);
		if (health.ok) {
			return { client, info, health };
		}
	} catch {
		// Unreachable or stale socket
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
				JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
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

		// Check if the existing boot lock belongs to a dead PID or is stale.
		try {
			const raw = JSON.parse(readFileSync(lockFile, "utf8")) as {
				pid?: number;
				createdAt?: number;
			};
			const holderAlive =
				typeof raw.pid === "number" ? isProcessAlive(raw.pid) : false;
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

	// 1. Fast path (~0.5 ms when warm)
	const fast = await tryConnectHealthy(paths.infoFile);
	if (fast) return fast.client;

	ensureSecureDir(paths.aqvenDir);
	const deadline =
		Date.now() + (options.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS);

	while (Date.now() < deadline) {
		const recheck = await tryConnectHealthy(paths.infoFile);
		if (recheck) return recheck.client;

		const lock = tryAcquireBootLock(paths.bootLockFile);
		if (lock.acquired) {
			try {
				const underLock = await tryConnectHealthy(paths.infoFile);
				if (underLock) return underLock.client;

				spawnDetachedControllerProcess({
					workspaceRoot: paths.workspaceRoot,
					dbUrl: paths.dbUrl,
					logFile: paths.logFile,
					idleTtlMs: options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
					probesDir: options.probesDir,
				});

				while (Date.now() < deadline) {
					await sleep(25);
					const booted = await tryConnectHealthy(paths.infoFile, 1_000);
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

	throw new Error(
		`Timed out waiting for AQVEN controller daemon to start at ${paths.aqvenDir} (check ${paths.logFile})`,
	);
}

export async function readControllerStatus(
	options: EnsureControllerOptions = {},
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

	const connected = await tryConnectHealthy(paths.infoFile, 1_500);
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
		// Unreachable socket — check if PID is still alive
	} finally {
		client.close();
	}

	if (!rpcAccepted) {
		if (isProcessAlive(info.pid)) {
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

	const deadline = Date.now() + (options.timeoutMs ?? 5_000);
	while (Date.now() < deadline) {
		if (!isProcessAlive(info.pid) && !existsSync(paths.infoFile)) {
			return { stopped: true, pid: info.pid, wasStale: false };
		}
		if (!isProcessAlive(info.pid)) {
			removeFileQuietly(paths.infoFile);
			if (info.transport === "unix") removeFileQuietly(info.endpoint);
			return { stopped: true, pid: info.pid, wasStale: false };
		}
		await sleep(25);
	}

	if (isProcessAlive(info.pid)) {
		try {
			process.kill(info.pid, "SIGKILL");
		} catch {
			// Ignore
		}
	}
	removeFileQuietly(paths.infoFile);
	if (info.transport === "unix") removeFileQuietly(info.endpoint);
	return { stopped: true, pid: info.pid, wasStale: false };
}
