import { randomUUID } from "node:crypto";
import { stableStringify } from "@aqven/core";
import type { Verdict } from "@aqven/db";
import type { Client } from "@libsql/client";
import {
	GoldenSetNotFoundError,
	GoldenSetStateError,
	GoldenValidationError,
} from "./errors";

// The verdict vocabulary is owned by @aqven/db (VERDICTS); re-exported
// here so existing journal consumers keep a single import site.
export type { Verdict } from "@aqven/db";

export interface VerdictInput {
	targetKind: string;
	targetKey: string;
	runId?: string;
	verdict: Verdict;
	/** The reviewed candidate as produced by the run (snapshot at review time). */
	candidate?: unknown;
	/** Corrected payload, required when verdict is "fix". */
	correction?: unknown;
	rationale?: string;
}

export interface GoldenItemInput {
	itemKey: string;
	payload: unknown;
	sourceVerdictId?: string;
}

export interface GoldenSetView {
	goldenId: string;
	name: string;
	version: number;
	status: "draft" | "approved";
	items: Array<{
		itemKey: string;
		payload: unknown;
		sourceVerdictId?: string;
	}>;
}

/**
 * Human-in-the-loop store: verdicts are the ONLY write path into golden
 * datasets (architecture §3.7). Golden sets are append-only versions:
 * an approved set is immutable; changes happen by forking a new draft.
 */
export class GoldenStore {
	constructor(private readonly client: Client) {}

	async addVerdict(input: VerdictInput): Promise<string> {
		if (input.verdict === "fix" && input.correction === undefined) {
			throw new GoldenValidationError(
				"verdict 'fix' requires a correction payload",
			);
		}
		const verdictId = randomUUID();
		await this.client.execute({
			sql: `INSERT INTO verdicts (verdict_id, target_kind, target_key, run_id, verdict, candidate_json, correction_json, rationale)
			      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				verdictId,
				input.targetKind,
				input.targetKey,
				input.runId ?? null,
				input.verdict,
				input.candidate === undefined ? null : stableStringify(input.candidate),
				input.correction === undefined
					? null
					: stableStringify(input.correction),
				input.rationale ?? null,
			],
		});
		return verdictId;
	}

	async listVerdicts(filter: {
		targetKind?: string;
		runId?: string;
	}): Promise<
		Array<{
			verdictId: string;
			targetKey: string;
			verdict: Verdict;
			candidate?: unknown;
			correction?: unknown;
			rationale?: string;
		}>
	> {
		const conditions: string[] = [];
		const args: (string | null)[] = [];
		if (filter.targetKind) {
			conditions.push("target_kind = ?");
			args.push(filter.targetKind);
		}
		if (filter.runId) {
			conditions.push("run_id = ?");
			args.push(filter.runId);
		}
		const where =
			conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const result = await this.client.execute({
			sql: `SELECT verdict_id, target_key, verdict, candidate_json, correction_json, rationale
			      FROM verdicts ${where} ORDER BY created_at`,
			args,
		});
		return result.rows.map((row) => ({
			verdictId: String(row.verdict_id),
			targetKey: String(row.target_key),
			verdict: String(row.verdict) as Verdict,
			candidate:
				row.candidate_json === null
					? undefined
					: JSON.parse(String(row.candidate_json)),
			correction:
				row.correction_json === null
					? undefined
					: JSON.parse(String(row.correction_json)),
			rationale: row.rationale === null ? undefined : String(row.rationale),
		}));
	}

	async createGoldenSet(
		name: string,
	): Promise<{ goldenId: string; version: number }> {
		const existing = await this.client.execute({
			sql: "SELECT MAX(version) AS max_version FROM golden_sets WHERE name = ?",
			args: [name],
		});
		const version = Number(existing.rows[0]?.max_version ?? 0) + 1;
		const goldenId = randomUUID();
		await this.client.execute({
			sql: "INSERT INTO golden_sets (golden_id, name, version, status) VALUES (?, ?, ?, 'draft')",
			args: [goldenId, name, version],
		});
		return { goldenId, version };
	}

	async addGoldenItems(
		goldenId: string,
		items: GoldenItemInput[],
	): Promise<void> {
		await this.assertDraft(goldenId);
		if (items.length === 0) return;
		await this.client.batch(
			items.map((item) => ({
				sql: "INSERT INTO golden_items (golden_id, item_key, payload_json, source_verdict_id) VALUES (?, ?, ?, ?)",
				args: [
					goldenId,
					item.itemKey,
					stableStringify(item.payload),
					item.sourceVerdictId ?? null,
				],
			})),
		);
	}

	async approveGoldenSet(goldenId: string): Promise<void> {
		const result = await this.client.execute({
			sql: "UPDATE golden_sets SET status = 'approved' WHERE golden_id = ? AND status = 'draft'",
			args: [goldenId],
		});
		if (result.rowsAffected === 0) {
			throw new GoldenSetStateError(
				goldenId,
				`Golden set ${goldenId} not found or already approved (append-only)`,
			);
		}
	}

	/** New draft version with the same items — the only way to change an approved set. */
	async forkGoldenSet(
		goldenId: string,
	): Promise<{ goldenId: string; version: number }> {
		const source = await this.getGoldenSet({ goldenId });
		if (!source) throw new GoldenSetNotFoundError(goldenId);
		const fork = await this.createGoldenSet(source.name);
		await this.addGoldenItems(
			fork.goldenId,
			source.items.map((item) => ({
				itemKey: item.itemKey,
				payload: item.payload,
				sourceVerdictId: item.sourceVerdictId,
			})),
		);
		return fork;
	}

	async getGoldenSet(ref: {
		goldenId?: string;
		name?: string;
		version?: number;
	}): Promise<GoldenSetView | null> {
		let setRow: Record<string, unknown> | undefined;
		if (ref.goldenId) {
			const result = await this.client.execute({
				sql: "SELECT golden_id, name, version, status FROM golden_sets WHERE golden_id = ?",
				args: [ref.goldenId],
			});
			setRow = result.rows[0];
		} else if (ref.name) {
			const result = await this.client.execute({
				sql: `SELECT golden_id, name, version, status FROM golden_sets
				      WHERE name = ? AND version = ? `,
				args: [ref.name, ref.version ?? 0],
			});
			if (ref.version !== undefined) {
				setRow = result.rows[0];
			} else {
				const latest = await this.client.execute({
					sql: `SELECT golden_id, name, version, status FROM golden_sets
					      WHERE name = ? ORDER BY version DESC LIMIT 1`,
					args: [ref.name],
				});
				setRow = latest.rows[0];
			}
		}
		if (!setRow) return null;
		const items = await this.client.execute({
			sql: "SELECT item_key, payload_json, source_verdict_id FROM golden_items WHERE golden_id = ? ORDER BY item_key",
			args: [String(setRow.golden_id)],
		});
		return {
			goldenId: String(setRow.golden_id),
			name: String(setRow.name),
			version: Number(setRow.version),
			status: String(setRow.status) as "draft" | "approved",
			items: items.rows.map((row) => ({
				itemKey: String(row.item_key),
				payload: JSON.parse(String(row.payload_json)),
				sourceVerdictId:
					row.source_verdict_id === null
						? undefined
						: String(row.source_verdict_id),
			})),
		};
	}

	async listGoldenSets(): Promise<
		Array<{ goldenId: string; name: string; version: number; status: string }>
	> {
		const result = await this.client.execute(
			"SELECT golden_id, name, version, status FROM golden_sets ORDER BY name, version",
		);
		return result.rows.map((row) => ({
			goldenId: String(row.golden_id),
			name: String(row.name),
			version: Number(row.version),
			status: String(row.status),
		}));
	}

	private async assertDraft(goldenId: string): Promise<void> {
		const result = await this.client.execute({
			sql: "SELECT status FROM golden_sets WHERE golden_id = ?",
			args: [goldenId],
		});
		const status = result.rows[0]?.status;
		if (status === undefined) {
			throw new GoldenSetNotFoundError(goldenId);
		}
		if (status !== "draft") {
			throw new GoldenSetStateError(
				goldenId,
				`Golden set ${goldenId} is approved and immutable; fork it instead`,
			);
		}
	}
}
