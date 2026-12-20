/**
 * Singleton Controller Lease (`controller_lease` table, `lease_key = 'singleton'`).
 *
 * Uses SQLite `write` (`BEGIN IMMEDIATE`) transactions for atomic CAS acquisition,
 * monotonic epoch increments, PID + OS start-signature liveness protection against
 * post-sleep wall-clock jumps, dead-PID takeover, periodic heartbeating, and
 * immediate self-fencing (`onFenceLost`) if another controller takes over.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { ControllerTransport } from "@aqven/db/enums";
import type { Client } from "@libsql/client";
import { isProcessAlive } from "../repositories/run-leases";
import { sha256Hex } from "./paths";

export const LEASE_TTL_MS = 30_000;
export const LEASE_HEARTBEAT_MS = 10_000;
export const LEASE_HEALTH_CHECK_TIMEOUT_MS = 4_000;

let cachedSelfStartSignature: string | null = null;

/**
 * Reads an OS-level process birth signature for `pid` so we can distinguish a
 * genuinely live Controller PID after macOS lid-close sleep from a recycled PID.
 */
export function readProcessStartSignature(pid: number): string | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (pid === process.pid && cachedSelfStartSignature !== null) {
		return cachedSelfStartSignature;
	}
	if (!isProcessAlive(pid)) return null;

	// Fast-path Linux `/proc/<pid>/stat` field 22 (starttime in clock ticks after boot)
	if (process.platform === "linux") {
		try {
			const statPath = `/proc/${pid}/stat`;
			if (existsSync(statPath)) {
				const raw = readFileSync(statPath, "utf8");
				const closeParen = raw.lastIndexOf(")");
				if (closeParen > 0) {
					const afterComm = raw
						.slice(closeParen + 1)
						.trim()
						.split(/\s+/);
					// Field 3 is afterComm[0], so field 22 (starttime) is afterComm[19]
					const startTicks = afterComm[19];
					if (startTicks) {
						const sig = `proc:${pid}:${startTicks}`;
						if (pid === process.pid) cachedSelfStartSignature = sig;
						return sig;
					}
				}
			}
		} catch {
			// Fall through to ps or self fallback
		}
	}

	if (process.platform !== "win32") {
		try {
			const lstart = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
				timeout: 1_000,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			if (lstart.length > 0) {
				const sig = `ps:${pid}:${lstart}`;
				if (pid === process.pid) cachedSelfStartSignature = sig;
				return sig;
			}
		} catch {
			// Ignore if ps is unavailable in restricted container
		}
	}

	if (pid === process.pid) {
		const approxBootSec = Math.round(
			(Date.now() - process.uptime() * 1000) / 1000,
		);
		const sig = `self:${pid}:${approxBootSec}`;
		cachedSelfStartSignature = sig;
		return sig;
	}

	return null;
}

export interface ControllerLeaseSnapshot {
	controllerId: string;
	epoch: number;
	pid: number;
	startSignature: string | null;
	transport: ControllerTransport;
	endpoint: string;
	authTokenHash: string;
	codeGeneration: number;
	definitionsStamp: string | null;
	acquiredAt: string;
	heartbeatAt: string;
	expiresAt: string;
}

export interface AcquireControllerLeaseOptions {
	controllerId: string;
	pid?: number;
	startSignature?: string;
	transport: ControllerTransport;
	endpoint: string;
	authToken: string;
	definitionsStamp?: string | null;
	ttlMs?: number;
	heartbeatMs?: number;
	nowMs?: number;
	/** Only set after repeated 4_000ms health checks prove a live holder PID is unresponsive. */
	forceTakeover?: boolean;
	onFenceLost?: () => void;
}

export interface ControllerLeaseHandle {
	readonly controllerId: string;
	readonly epoch: number;
	readonly pid: number;
	getCodeGeneration(): number;
	getDefinitionsStamp(): string | null;
	heartbeatNow(nowMs?: number): Promise<boolean>;
	bumpCodeGeneration(newDefinitionsStamp: string): Promise<number>;
	updateEndpoint(endpoint: string): Promise<void>;
	release(): Promise<void>;
}

export type AcquireControllerLeaseOutcome =
	| {
			acquired: true;
			handle: ControllerLeaseHandle;
			snapshot: ControllerLeaseSnapshot;
	  }
	| {
			acquired: false;
			holder: ControllerLeaseSnapshot;
	  };

function mapLeaseRow(row: Record<string, unknown>): ControllerLeaseSnapshot {
	return {
		controllerId: String(row.controller_id),
		epoch: Number(row.epoch ?? 1),
		pid: Number(row.pid ?? 0),
		startSignature:
			row.start_signature != null ? String(row.start_signature) : null,
		transport: String(row.transport) as ControllerTransport,
		endpoint: String(row.endpoint),
		authTokenHash: String(row.auth_token_hash),
		codeGeneration: Number(row.code_generation ?? 1),
		definitionsStamp:
			row.definitions_stamp != null ? String(row.definitions_stamp) : null,
		acquiredAt: String(row.acquired_at),
		heartbeatAt: String(row.heartbeat_at),
		expiresAt: String(row.expires_at),
	};
}

export async function readControllerLease(
	client: Client,
): Promise<ControllerLeaseSnapshot | null> {
	const res = await client.execute(
		"SELECT * FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
	);
	const row = res.rows[0] as Record<string, unknown> | undefined;
	return row ? mapLeaseRow(row) : null;
}

export function doesHolderSignatureMatch(
	holderPid: number,
	holderStartSignature: string | null,
	precomputedOsSignature?: string | null,
	callerPid?: number,
	explicitCallerSignature?: string,
): boolean {
	if (!holderStartSignature) return false;
	if (explicitCallerSignature !== undefined && callerPid === holderPid) {
		return holderStartSignature === explicitCallerSignature;
	}
	const liveSig =
		precomputedOsSignature !== undefined
			? precomputedOsSignature
			: readProcessStartSignature(holderPid);
	return liveSig !== null && holderStartSignature === liveSig;
}

export async function acquireControllerLease(
	client: Client,
	options: AcquireControllerLeaseOptions,
): Promise<AcquireControllerLeaseOutcome> {
	const pid = options.pid ?? process.pid;
	const ttlMs = options.ttlMs ?? LEASE_TTL_MS;
	const heartbeatMs = options.heartbeatMs ?? LEASE_HEARTBEAT_MS;
	const nowMs = options.nowMs ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const expiresIso = new Date(nowMs + ttlMs).toISOString();
	const authTokenHash = sha256Hex(options.authToken);
	const startSignature =
		options.startSignature ??
		readProcessStartSignature(pid) ??
		`${pid}:${Math.trunc(process.uptime() * 1000)}`;

	// Pre-inspect current holder outside BEGIN IMMEDIATE so OS start-signature lookup
	// never holds a SQLite write lock.
	const preExisting = await readControllerLease(client).catch(() => null);
	const preHolderOsSig =
		preExisting &&
		preExisting.controllerId !== options.controllerId &&
		isProcessAlive(preExisting.pid)
			? readProcessStartSignature(preExisting.pid)
			: null;

	// Interactive "write" transaction executes BEGIN IMMEDIATE in LibSQL/SQLite.
	const tx = await client.transaction("write");
	let epoch = 1;
	let codeGeneration = 1;
	let definitionsStamp: string | null = options.definitionsStamp ?? null;

	try {
		const existingRes = await tx.execute(
			"SELECT * FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
		);
		const existingRow = existingRes.rows[0] as
			| Record<string, unknown>
			| undefined;

		if (existingRow) {
			const existing = mapLeaseRow(existingRow);
			const expiresMs = Date.parse(existing.expiresAt);
			const unexpired = Number.isFinite(expiresMs) && expiresMs > nowMs;
			const holderAlive = isProcessAlive(existing.pid);
			const holderSig =
				preExisting?.pid === existing.pid
					? preHolderOsSig
					: holderAlive
						? readProcessStartSignature(existing.pid)
						: null;
			const sameLiveHolder =
				holderAlive &&
				doesHolderSignatureMatch(
					existing.pid,
					existing.startSignature,
					holderSig,
					pid,
					options.startSignature,
				);

			// Never steal `controller_lease` from a live Controller PID whose OS
			// `startSignature` matches solely because wall-clock `expires_at` jumped
			// during macOS lid-close sleep (unless `forceTakeover` is explicitly set
			// after repeated 4_000ms health check failures).
			if (
				existing.controllerId !== options.controllerId &&
				holderAlive &&
				(unexpired || (sameLiveHolder && !options.forceTakeover))
			) {
				await tx.rollback();
				return { acquired: false, holder: existing };
			}

			epoch = existing.epoch + 1;
			codeGeneration = Math.max(1, existing.codeGeneration);
			if (definitionsStamp === null) {
				definitionsStamp = existing.definitionsStamp;
			}

			const casUpdate = await tx.execute({
				sql: `UPDATE controller_lease
				      SET controller_id = ?,
				          epoch = ?,
				          pid = ?,
				          start_signature = ?,
				          transport = ?,
				          endpoint = ?,
				          auth_token_hash = ?,
				          code_generation = ?,
				          definitions_stamp = ?,
				          acquired_at = ?,
				          heartbeat_at = ?,
				          expires_at = ?
				      WHERE lease_key = 'singleton' AND epoch = ?`,
				args: [
					options.controllerId,
					epoch,
					pid,
					startSignature,
					options.transport,
					options.endpoint,
					authTokenHash,
					codeGeneration,
					definitionsStamp,
					nowIso,
					nowIso,
					expiresIso,
					existing.epoch,
				],
			});
			if (casUpdate.rowsAffected !== 1) {
				const racedRes = await tx.execute(
					"SELECT * FROM controller_lease WHERE lease_key = 'singleton' LIMIT 1",
				);
				await tx.rollback();
				return {
					acquired: false,
					holder: mapLeaseRow(racedRes.rows[0] as Record<string, unknown>),
				};
			}
		} else {
			await tx.execute({
				sql: `INSERT INTO controller_lease (
				        lease_key, controller_id, epoch, pid, start_signature,
				        transport, endpoint, auth_token_hash, code_generation,
				        definitions_stamp, acquired_at, heartbeat_at, expires_at
				      ) VALUES ('singleton', ?, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
				args: [
					options.controllerId,
					pid,
					startSignature,
					options.transport,
					options.endpoint,
					authTokenHash,
					definitionsStamp,
					nowIso,
					nowIso,
					expiresIso,
				],
			});
		}

		await tx.commit();
	} catch (error) {
		try {
			await tx.rollback();
		} catch {
			// Transaction already closed
		}
		throw error;
	}

	let fenced = false;
	let released = false;
	let timer: NodeJS.Timeout | undefined;

	const triggerFence = () => {
		if (fenced || released) return;
		fenced = true;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		options.onFenceLost?.();
	};

	const heartbeatNow = async (beatNowMs = Date.now()): Promise<boolean> => {
		if (released || fenced) return false;
		const beatIso = new Date(beatNowMs).toISOString();
		const nextExpIso = new Date(beatNowMs + ttlMs).toISOString();
		try {
			const updated = await client.execute({
				sql: `UPDATE controller_lease
				      SET heartbeat_at = ?,
				          expires_at = ?,
				          code_generation = ?,
				          definitions_stamp = ?
				      WHERE lease_key = 'singleton'
				        AND controller_id = ?
				        AND epoch = ?`,
				args: [
					beatIso,
					nextExpIso,
					codeGeneration,
					definitionsStamp,
					options.controllerId,
					epoch,
				],
			});
			if (updated.rowsAffected === 0) {
				triggerFence();
				return false;
			}
			return true;
		} catch {
			return !fenced;
		}
	};

	timer = setInterval(() => {
		void heartbeatNow();
	}, heartbeatMs);
	timer.unref?.();

	const snapshot: ControllerLeaseSnapshot = {
		controllerId: options.controllerId,
		epoch,
		pid,
		startSignature,
		transport: options.transport,
		endpoint: options.endpoint,
		authTokenHash,
		codeGeneration,
		definitionsStamp,
		acquiredAt: nowIso,
		heartbeatAt: nowIso,
		expiresAt: expiresIso,
	};

	const handle: ControllerLeaseHandle = {
		controllerId: options.controllerId,
		epoch,
		pid,
		getCodeGeneration: () => codeGeneration,
		getDefinitionsStamp: () => definitionsStamp,
		heartbeatNow,
		async bumpCodeGeneration(newDefinitionsStamp: string): Promise<number> {
			if (released || fenced) return codeGeneration;
			codeGeneration += 1;
			definitionsStamp = newDefinitionsStamp;
			await heartbeatNow();
			return codeGeneration;
		},
		async updateEndpoint(endpoint: string): Promise<void> {
			if (released || fenced) return;
			const updated = await client.execute({
				sql: `UPDATE controller_lease
				      SET endpoint = ?
				      WHERE lease_key = 'singleton'
				        AND controller_id = ?
				        AND epoch = ?`,
				args: [endpoint, options.controllerId, epoch],
			});
			if (updated.rowsAffected === 0) {
				triggerFence();
			}
		},
		async release(): Promise<void> {
			if (released) return;
			released = true;
			if (timer) {
				clearInterval(timer);
				timer = undefined;
			}
			try {
				await client.execute({
					sql: `DELETE FROM controller_lease
					      WHERE lease_key = 'singleton'
					        AND controller_id = ?
					        AND epoch = ?`,
					args: [options.controllerId, epoch],
				});
			} catch {
				// Best effort if DB already closed
			}
		},
	};

	return { acquired: true, handle, snapshot };
}
