/**
 * `$cp: 2` token contracts, constants, external step-io reader, and
 * `assertBoundedWorkflowState` inline-media / 512 KiB bloat guards.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import { CheckpointStateError } from "../errors";

export const CHECKPOINT_PAYLOADS_TABLE = "voltagent_checkpoint_payloads";
export const RESTART_CHECKPOINT_KEY = "__voltagent_restart_checkpoint";
export const FORMAT_KEY = "__aqven_checkpoint_format";
/** Payloads at or below this serialized size stay inline in the row. */
export const INLINE_MAX = 4096;
/** Bound cross-pass caches by approximated heap bytes (32 MB). */
export const RESOLVE_CACHE_BYTES = 32 * 1024 * 1024;
/** Hard deterministic ceiling on durable `workflowState` and `suspendData` JSON size (512 KiB). */
export const MAX_WORKFLOW_STATE_BYTES = 512 * 1024;

const INLINE_DATA_URI_RE =
	/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{4096,}/i;

export type RecordValue = Record<string, unknown>;

export interface JournalToken {
	$cp: 2;
	t: "j";
	k: "si" | "so" | "ri";
	r: string;
	h: string;
}

export interface StoreToken {
	$cp: 2;
	t: "s";
	h: string;
}

export type CheckpointToken = JournalToken | StoreToken;

export interface StepRef {
	rowId: string;
	si: string | null;
	so: string | null;
}

export interface RunIndex {
	probeId?: string;
	runInputHash?: string | null;
	steps: Map<string, StepRef>;
	fileHashes: Map<string, string>;
}

export interface SlotHint {
	kind: "si" | "so" | "ri";
	stepId?: string;
}

export function isRecord(value: unknown): value is RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isToken(value: unknown): value is CheckpointToken {
	return (
		isRecord(value) &&
		value.$cp === 2 &&
		typeof value.h === "string" &&
		(value.t === "s" ||
			(value.t === "j" &&
				typeof value.r === "string" &&
				(value.k === "si" || value.k === "so" || value.k === "ri")))
	);
}

export function isCompact(state: WorkflowStateEntry): boolean {
	return (
		isRecord(state.metadata) &&
		isRecord(state.metadata[FORMAT_KEY]) &&
		state.metadata[FORMAT_KEY].v === 2
	);
}

export function sha256(text: string | Buffer): string {
	return createHash("sha256").update(text).digest("hex");
}

export function isTruncatedMarker(parsed: unknown): parsed is { file: string } {
	return (
		isRecord(parsed) &&
		parsed.truncated === true &&
		typeof parsed.file === "string"
	);
}

export async function readExternalStepIoText(
	journal: Pick<Client, "execute">,
	dbDir: string | null,
	runs: Map<string, RunIndex>,
	runId: string,
	file: string,
): Promise<string | null> {
	let index = runs.get(runId);
	if (!index) {
		index = { steps: new Map(), fileHashes: new Map() };
		runs.set(runId, index);
	}
	if (index.probeId === undefined) {
		const row = await journal.execute({
			sql: "SELECT probe_id FROM runs WHERE run_id = ?",
			args: [runId],
		});
		index.probeId = String(row.rows[0]?.probe_id ?? "_unknown");
	}
	const probeId = index.probeId;
	const candidates = path.isAbsolute(file)
		? [file]
		: [
				...(dbDir ? [path.join(dbDir, "runs", probeId, file)] : []),
				path.resolve(".aqven", "runs", probeId, file),
				path.resolve(file),
			];
	for (const candidate of candidates) {
		try {
			return await readFile(candidate, "utf8");
		} catch {
			// try next candidate
		}
	}
	return null;
}

function findInlineMediaInState(
	value: unknown,
	currentPath: string,
	seen: Set<unknown>,
): string | null {
	if (typeof value === "string") {
		if (value.length >= 4120 && INLINE_DATA_URI_RE.test(value)) {
			return currentPath;
		}
		return null;
	}
	if (value === null || typeof value !== "object") return null;
	if (isToken(value)) return null;
	if (seen.has(value)) return null;
	seen.add(value);
	if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
		return currentPath;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			const hit = findInlineMediaInState(
				value[i],
				`${currentPath}[${i}]`,
				seen,
			);
			if (hit) return hit;
		}
		return null;
	}
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		const hit = findInlineMediaInState(
			v,
			currentPath ? `${currentPath}.${k}` : k,
			seen,
		);
		if (hit) return hit;
	}
	return null;
}

export function assertBoundedWorkflowState(
	executionId: string,
	state: WorkflowStateEntry,
): void {
	if (state.workflowState !== undefined && state.workflowState !== null) {
		const inlineHit = findInlineMediaInState(
			state.workflowState,
			"workflowState",
			new Set(),
		);
		if (inlineHit) {
			throw new CheckpointStateError(
				`WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN: execution "${executionId}" attempted to store inline binary/base64 media at "${inlineHit}". Store media on disk/blobs and pass lightweight file/blob references instead.`,
			);
		}
		if (!isToken(state.workflowState)) {
			const serializedBytes = Buffer.byteLength(
				JSON.stringify(state.workflowState),
				"utf8",
			);
			if (serializedBytes > MAX_WORKFLOW_STATE_BYTES) {
				throw new CheckpointStateError(
					`WORKFLOW_STATE_BLOAT_FORBIDDEN: execution "${executionId}" workflowState serialized to ${serializedBytes} bytes (limit ${MAX_WORKFLOW_STATE_BYTES} bytes). Keep large stage outputs in journal steps/files, never inside workflowState.`,
				);
			}
		}
	}
	const suspendData = isRecord(state.suspension)
		? state.suspension.suspendData
		: undefined;
	if (suspendData !== undefined && suspendData !== null) {
		const inlineHit = findInlineMediaInState(
			suspendData,
			"suspension.suspendData",
			new Set(),
		);
		if (inlineHit) {
			throw new CheckpointStateError(
				`WORKFLOW_STATE_INLINE_MEDIA_FORBIDDEN: execution "${executionId}" attempted to store inline binary/base64 media at "${inlineHit}".`,
			);
		}
		if (!isToken(suspendData)) {
			const serializedBytes = Buffer.byteLength(
				JSON.stringify(suspendData),
				"utf8",
			);
			if (serializedBytes > MAX_WORKFLOW_STATE_BYTES) {
				throw new CheckpointStateError(
					`WORKFLOW_STATE_BLOAT_FORBIDDEN: execution "${executionId}" suspension.suspendData serialized to ${serializedBytes} bytes (limit ${MAX_WORKFLOW_STATE_BYTES} bytes).`,
				);
			}
		}
	}
}
