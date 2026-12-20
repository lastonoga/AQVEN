/**
 * Workspace & cross-platform IPC endpoint resolution for the Unified Controller.
 *
 * Avoids the macOS/BSD 104-byte `sun_path` limit on deep workspace paths by
 * falling back to a `0o700` per-UID temp directory (`ctl-<sha256[:16]>.sock`)
 * whenever `.aqven/controller.sock` exceeds 96 UTF-8 bytes, and uses Named Pipes
 * on Windows.
 */
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ControllerTransport } from "@aqven/db/enums";

export const MAX_UNIX_SOCKET_BYTES = 96;

export interface ControllerConnectionInfo {
	controllerId: string;
	epoch: number;
	pid: number;
	startSignature?: string | null;
	transport: ControllerTransport;
	endpoint: string;
	authToken: string;
	workspaceRoot: string;
	aqvenDir: string;
	dbUrl: string;
	startedAt: string;
}

export interface ResolvedControllerPaths {
	workspaceRoot: string;
	aqvenDir: string;
	dbUrl: string;
	infoFile: string;
	bootLockFile: string;
	logFile: string;
	transport: ControllerTransport;
	endpoint: string;
	socketDir: string | null;
	usesShortSocketFallback: boolean;
}

export interface ControllerPathOptions {
	workspaceRoot?: string;
	dbUrl?: string;
	transport?: ControllerTransport;
}

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function resolveWorkspaceAndDb(options?: ControllerPathOptions): {
	workspaceRoot: string;
	aqvenDir: string;
	dbUrl: string;
} {
	const rawDbUrl =
		options?.dbUrl ??
		process.env.AQVEN_DB_URL ??
		process.env.PLATFORM_DB_URL ??
		undefined;

	if (options?.workspaceRoot) {
		const workspaceRoot = path.resolve(options.workspaceRoot);
		const aqvenDir = path.join(workspaceRoot, ".aqven");
		let dbUrl: string;
		if (!rawDbUrl) {
			dbUrl = `file:${path.join(aqvenDir, "platform.db")}`;
		} else if (rawDbUrl.startsWith("file:")) {
			const filePart = rawDbUrl.slice("file:".length);
			const absFile = path.isAbsolute(filePart)
				? filePart
				: path.resolve(workspaceRoot, filePart);
			dbUrl = `file:${absFile}`;
		} else {
			dbUrl = rawDbUrl;
		}
		return { workspaceRoot, aqvenDir, dbUrl };
	}

	if (rawDbUrl?.startsWith("file:")) {
		const filePart = rawDbUrl.slice("file:".length);
		if (filePart && filePart !== ":memory:" && !filePart.includes("?")) {
			const absDbFile = path.resolve(filePart);
			const dbParent = path.dirname(absDbFile);
			if (path.basename(dbParent) === ".aqven") {
				return {
					workspaceRoot: path.dirname(dbParent),
					aqvenDir: dbParent,
					dbUrl: `file:${absDbFile}`,
				};
			}
			return {
				workspaceRoot: dbParent,
				aqvenDir: path.join(dbParent, ".aqven"),
				dbUrl: `file:${absDbFile}`,
			};
		}
	}

	const workspaceRoot = path.resolve(
		process.env.AQVEN_WORKSPACE_ROOT ?? process.cwd(),
	);
	const aqvenDir = path.join(workspaceRoot, ".aqven");
	const dbUrl = rawDbUrl ?? `file:${path.join(aqvenDir, "platform.db")}`;
	return { workspaceRoot, aqvenDir, dbUrl };
}

export function resolveControllerPaths(
	options?: ControllerPathOptions,
): ResolvedControllerPaths {
	const { workspaceRoot, aqvenDir, dbUrl } = resolveWorkspaceAndDb(options);
	const absAqvenDir = path.resolve(aqvenDir);
	const infoFile = path.join(absAqvenDir, "controller.json");
	const bootLockFile = path.join(absAqvenDir, "controller.boot.lock");
	const logFile = path.join(absAqvenDir, "controller.log");

	if (options?.transport === "tcp") {
		return {
			workspaceRoot,
			aqvenDir: absAqvenDir,
			dbUrl,
			infoFile,
			bootLockFile,
			logFile,
			transport: "tcp",
			endpoint: "http://127.0.0.1:0",
			socketDir: null,
			usesShortSocketFallback: false,
		};
	}

	if (process.platform === "win32" || options?.transport === "pipe") {
		const digest = sha256Hex(absAqvenDir).slice(0, 24);
		return {
			workspaceRoot,
			aqvenDir: absAqvenDir,
			dbUrl,
			infoFile,
			bootLockFile,
			logFile,
			transport: "pipe",
			endpoint: `\\\\.\\pipe\\aqven-ctl-${digest}`,
			socketDir: null,
			usesShortSocketFallback: false,
		};
	}

	const candidateSock = path.join(absAqvenDir, "controller.sock");
	if (Buffer.byteLength(candidateSock, "utf8") <= MAX_UNIX_SOCKET_BYTES) {
		return {
			workspaceRoot,
			aqvenDir: absAqvenDir,
			dbUrl,
			infoFile,
			bootLockFile,
			logFile,
			transport: "unix",
			endpoint: candidateSock,
			socketDir: absAqvenDir,
			usesShortSocketFallback: false,
		};
	}

	const uidTag =
		typeof process.getuid === "function" ? String(process.getuid()) : "u";
	const shortDir = path.join(tmpdir(), `aqven-${uidTag}`);
	const shortSock = path.join(
		shortDir,
		`ctl-${sha256Hex(absAqvenDir).slice(0, 16)}.sock`,
	);
	return {
		workspaceRoot,
		aqvenDir: absAqvenDir,
		dbUrl,
		infoFile,
		bootLockFile,
		logFile,
		transport: "unix",
		endpoint: shortSock,
		socketDir: shortDir,
		usesShortSocketFallback: true,
	};
}

export function ensureSecureDir(dirPath: string): void {
	mkdirSync(dirPath, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") {
		try {
			chmodSync(dirPath, 0o700);
		} catch {
			// Best effort on shared filesystems
		}
	}
}

export function secureSocketPermissions(sockPath: string): void {
	if (process.platform !== "win32" && existsSync(sockPath)) {
		try {
			chmodSync(sockPath, 0o600);
		} catch {
			// Ignore if socket unlinked concurrently
		}
	}
}

export function writeControllerInfoAtomic(
	infoFile: string,
	info: ControllerConnectionInfo,
): void {
	ensureSecureDir(path.dirname(infoFile));
	const tmpPath = `${infoFile}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmpPath, `${JSON.stringify(info, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	renameSync(tmpPath, infoFile);
}

export function readControllerInfo(
	infoFile: string,
): ControllerConnectionInfo | null {
	try {
		if (!existsSync(infoFile)) return null;
		const parsed = JSON.parse(
			readFileSync(infoFile, "utf8"),
		) as Partial<ControllerConnectionInfo>;
		if (
			typeof parsed?.controllerId !== "string" ||
			typeof parsed?.endpoint !== "string" ||
			typeof parsed?.authToken !== "string" ||
			typeof parsed?.transport !== "string" ||
			typeof parsed?.pid !== "number"
		) {
			return null;
		}
		return parsed as ControllerConnectionInfo;
	} catch {
		return null;
	}
}

export function removeFileQuietly(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch {
		// Already removed or absent
	}
}
