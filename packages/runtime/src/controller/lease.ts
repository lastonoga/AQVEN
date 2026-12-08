/**
 * Singleton Controller Lease (`controller_lease` table, `lease_key = 'singleton'`).
 *
 * Uses SQLite `write` (`BEGIN IMMEDIATE`) transactions for atomic CAS acquisition,
 * monotonic epoch increments, dead-PID takeover, periodic heartbeating, and
 * immediate self-fencing (`onFenceLost`) if another controller steals the lease.
 */
import type { ControllerTransport } from "@aqven/db/enums";
import type { Client } from "@libsql/client";
import { isProcessAlive } from "../repositories/run-leases";
import { sha256Hex } from "./paths";

export const LEASE_TTL_MS = 30_000;
export const LEASE_HEARTBEAT_MS = 10_000;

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
		options.startSignature ?? `${pid}:${Math.trunc(process.uptime() * 1000)}`;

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

			if (
				existing.controllerId !== options.controllerId &&
				unexpired &&
				holderAlive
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
