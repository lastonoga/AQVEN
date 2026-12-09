/**
 * Durable intra-stage sync call memoization (`batch_sync_calls`) for hybrid
 * sync + batch pipeline stages.
 *
 * When a batch-enabled pipeline stage contains synchronous LLM calls alongside
 * batch calls — e.g. `batch.routes[model].enabled = false` (`gpt-6-luna` critic),
 * `schema_validation` auto-repair rounds, `minBatchSize` sync-bypassed calls,
 * tool-calling turns, or quarantined sync fallbacks — re-entering the stage on
 * subsequent batch waves must replay those already-completed sync calls
 * deterministically (`0ms`, `$0`, `dedupAttempt: true`) rather than re-invoking
 * the live LLM and drifting downstream batch `requestHash` values into an
 * infinite wave-miss loop.
 */
import { createHash } from "node:crypto";
import { contentHash } from "@aqven/core";
import type { Client } from "@libsql/client";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Bytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Sanitize an arbitrary `LanguageModelV3CallOptions` branch into pure,
 * deterministic JSON-hashable values (hashing binary `Uint8Array` / `ArrayBuffer`
 * / `Buffer` payloads by SHA-256 and dropping functions, `AbortSignal`, and symbols).
 */
function canonicalizeForHash(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return null;
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value;
	}
	if (typeof value === "function" || typeof value === "symbol") {
		return undefined;
	}
	if (value instanceof Uint8Array) {
		return { __bytesSha256: sha256Bytes(value), byteLength: value.byteLength };
	}
	if (value instanceof ArrayBuffer) {
		const view = new Uint8Array(value);
		return { __bytesSha256: sha256Bytes(view), byteLength: view.byteLength };
	}
	if (value instanceof URL) {
		return value.toString();
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (typeof AbortSignal !== "undefined" && value instanceof AbortSignal) {
		return undefined;
	}
	if (depth > 24) {
		return "[max_depth]";
	}
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeForHash(item, depth + 1));
	}
	if (isPlainRecord(value)) {
		if (value.type === "Buffer" && Array.isArray(value.data)) {
			const bytes = Uint8Array.from(
				value.data.map((n) => (typeof n === "number" ? n : 0)),
			);
			return {
				__bytesSha256: sha256Bytes(bytes),
				byteLength: bytes.byteLength,
			};
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			if (key === "abortSignal" || key === "headers") continue;
			const next = canonicalizeForHash(value[key], depth + 1);
			if (next !== undefined) {
				out[key] = next;
			}
		}
		return out;
	}
	return String(value);
}

export interface ComputeSyncCallHashInput {
	modelId: string;
	provider?: string;
	providerPin?: string;
	agentName?: string;
	scopeStage?: string;
	scopeItemKey?: string;
	callOptions: Record<string, unknown>;
}

export function computeSyncCallHash(input: ComputeSyncCallHashInput): string {
	return contentHash({
		v: 1,
		modelId: input.modelId,
		provider: input.provider ?? "",
		providerPin: input.providerPin ?? "",
		agentName: input.agentName ?? "",
		scopeStage: input.scopeStage ?? "",
		scopeItemKey: input.scopeItemKey ?? "",
		prompt: canonicalizeForHash(input.callOptions.prompt),
		responseFormat: canonicalizeForHash(input.callOptions.responseFormat),
		tools: canonicalizeForHash(input.callOptions.tools),
		toolChoice: canonicalizeForHash(input.callOptions.toolChoice),
		temperature: canonicalizeForHash(input.callOptions.temperature),
		topP: canonicalizeForHash(input.callOptions.topP),
		topK: canonicalizeForHash(input.callOptions.topK),
		maxOutputTokens: canonicalizeForHash(input.callOptions.maxOutputTokens),
		stopSequences: canonicalizeForHash(input.callOptions.stopSequences),
		seed: canonicalizeForHash(input.callOptions.seed),
		providerOptions: canonicalizeForHash(input.callOptions.providerOptions),
	});
}

const NON_CACHEABLE_FINISH_REASONS = new Set([
	"length",
	"max_tokens",
	"error",
	"content-filter",
	"content_filter",
]);

function extractFinishReasonTokens(finishReason: unknown): string[] {
	if (typeof finishReason === "string") {
		return [finishReason.toLowerCase()];
	}
	if (isPlainRecord(finishReason)) {
		const tokens: string[] = [];
		if (typeof finishReason.unified === "string") {
			tokens.push(finishReason.unified.toLowerCase());
		}
		if (typeof finishReason.raw === "string") {
			tokens.push(finishReason.raw.toLowerCase());
		}
		return tokens;
	}
	return [];
}

function containsBinaryBuffer(value: unknown, depth = 0): boolean {
	if (value instanceof Uint8Array || value instanceof ArrayBuffer) return true;
	if (depth > 12 || !value || typeof value !== "object") return false;
	if (Array.isArray(value)) {
		return value.some((item) => containsBinaryBuffer(item, depth + 1));
	}
	return Object.values(value).some((v) => containsBinaryBuffer(v, depth + 1));
}

export function isCacheableSyncGenerateResult(
	outcome: unknown,
): outcome is Record<string, unknown> {
	if (!isPlainRecord(outcome) || !Array.isArray(outcome.content)) {
		return false;
	}
	for (const token of extractFinishReasonTokens(outcome.finishReason)) {
		if (NON_CACHEABLE_FINISH_REASONS.has(token)) {
			return false;
		}
	}
	if (containsBinaryBuffer(outcome.content)) {
		return false;
	}
	return true;
}

export function serializeSyncGenerateResult(
	outcome: Record<string, unknown>,
	sourceAttemptId?: string,
): string {
	const rawResp = isPlainRecord(outcome.response)
		? outcome.response
		: undefined;
	const slimResponse = rawResp
		? {
				...(rawResp.id !== undefined ? { id: rawResp.id } : {}),
				...(rawResp.modelId !== undefined ? { modelId: rawResp.modelId } : {}),
				timestamp:
					rawResp.timestamp instanceof Date
						? rawResp.timestamp.toISOString()
						: typeof rawResp.timestamp === "string"
							? rawResp.timestamp
							: new Date().toISOString(),
			}
		: undefined;

	const existingMeta = isPlainRecord(outcome.providerMetadata)
		? outcome.providerMetadata
		: undefined;
	const mergedMeta =
		sourceAttemptId !== undefined
			? {
					...(existingMeta ?? {}),
					aqven: {
						...(isPlainRecord(existingMeta?.aqven) ? existingMeta.aqven : {}),
						sourceAttemptId,
					},
				}
			: existingMeta;

	return JSON.stringify({
		content: outcome.content,
		finishReason: outcome.finishReason ?? { unified: "stop", raw: "stop" },
		...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
		warnings: Array.isArray(outcome.warnings) ? outcome.warnings : [],
		...(slimResponse !== undefined ? { response: slimResponse } : {}),
		...(mergedMeta !== undefined ? { providerMetadata: mergedMeta } : {}),
	});
}

export function deserializeCachedSyncGenerateResult(
	json: string,
	dedupAttempt = true,
): Record<string, unknown> {
	const parsed = JSON.parse(json) as Record<string, unknown>;
	const rawResp = isPlainRecord(parsed.response) ? parsed.response : undefined;
	const revivedResponse = rawResp
		? {
				...rawResp,
				timestamp:
					typeof rawResp.timestamp === "string"
						? new Date(rawResp.timestamp)
						: new Date(),
			}
		: { timestamp: new Date() };

	const existingMeta = isPlainRecord(parsed.providerMetadata)
		? parsed.providerMetadata
		: {};
	const existingAqven = isPlainRecord(existingMeta.aqven)
		? existingMeta.aqven
		: {};

	return {
		...parsed,
		response: revivedResponse,
		providerMetadata: {
			...existingMeta,
			aqven: {
				...existingAqven,
				syncCacheHit: true,
				...(dedupAttempt ? { dedupAttempt: true } : {}),
			},
		},
	};
}

export interface BatchSyncCacheToken {
	readonly client: Client;
	readonly pipelineRunId: string;
	readonly runId: string;
	readonly itemKey: string;
	readonly stageId: string;
	readonly stepRowId?: string;
	readonly callHash: string;
	readonly agentName?: string;
	readonly modelRequested: string;
}

const ENSURE_SYNC_CACHE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS batch_sync_calls (
  run_id          TEXT NOT NULL,
  stage_id        TEXT NOT NULL,
  call_hash       TEXT NOT NULL,
  pipeline_run_id TEXT NOT NULL,
  item_key        TEXT NOT NULL,
  agent_name      TEXT,
  model_requested TEXT NOT NULL,
  result_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (run_id, stage_id, call_hash)
)`;

export async function findCachedBatchSyncCall(
	client: Client,
	params: {
		runId: string;
		stageId: string;
		callHash: string;
	},
): Promise<Record<string, unknown> | null> {
	try {
		const res = await client.execute({
			sql: `SELECT result_json
			      FROM batch_sync_calls
			      WHERE run_id = ? AND stage_id = ? AND call_hash = ?
			      LIMIT 1`,
			args: [params.runId, params.stageId, params.callHash],
		});
		const row = res.rows[0];
		if (!row || typeof row.result_json !== "string") {
			return null;
		}
		return deserializeCachedSyncGenerateResult(row.result_json, true);
	} catch {
		return null;
	}
}

export async function storeCachedBatchSyncCall(
	token: BatchSyncCacheToken,
	outcome: unknown,
): Promise<void> {
	if (!isCacheableSyncGenerateResult(outcome)) {
		return;
	}
	let sourceAttemptId: string | undefined;
	if (token.stepRowId) {
		try {
			const attRes = await token.client.execute({
				sql: `SELECT attempt_id FROM attempts
				      WHERE run_id = ? AND step_row_id = ?
				      ORDER BY attempt_seq DESC LIMIT 1`,
				args: [token.runId, token.stepRowId],
			});
			const rawAttId = attRes.rows[0]?.attempt_id;
			if (typeof rawAttId === "string" && rawAttId.length > 0) {
				sourceAttemptId = rawAttId;
			}
		} catch {
			// Best-effort attempt lookup
		}
	}
	const resultJson = serializeSyncGenerateResult(outcome, sourceAttemptId);
	const insertStmt = {
		sql: `INSERT OR REPLACE INTO batch_sync_calls (
		        run_id, stage_id, call_hash, pipeline_run_id, item_key,
		        agent_name, model_requested, result_json
		      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		args: [
			token.runId,
			token.stageId,
			token.callHash,
			token.pipelineRunId,
			token.itemKey,
			token.agentName ?? null,
			token.modelRequested,
			resultJson,
		],
	};
	try {
		await token.client.execute(insertStmt);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes("no such table")) {
			try {
				await token.client.execute(ENSURE_SYNC_CACHE_TABLE_SQL);
				await token.client.execute(insertStmt);
			} catch {
				// Best-effort cache write (e.g. read-only handle)
			}
		}
	}
}
