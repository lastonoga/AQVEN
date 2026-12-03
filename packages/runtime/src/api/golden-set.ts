/**
 * Journal golden-set read (backend-gaps #17).
 *
 * GET /api/probes/:id/golden-set — the set bound through definition.golden.set:
 * ALL versions (append-only history) + the items of the LATEST version with
 * their source verdicts (verdicts are the only write path into golden sets).
 * A probe without a set binding (file-first project) honestly returns empty
 * versions/items — the studio renders the journal-set section only for set
 * bindings. Full access, no caps (owner rule 2026-11-23).
 */
import type { GoldenSetItem, GoldenSetVersion } from "@aqven/shared";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import { toStabilityItem } from "../stability";
import { type ApiContext, probeOf } from "./context";
import { discriminatorFieldOf, displayOfItem } from "./journal";

export interface GoldenSetView {
	versions: GoldenSetVersion[];
	items: GoldenSetItem[];
}

/** Item display text: uses the probe's golden adapter when available; otherwise
 *  item_key + the payload's label when present. */
function itemText(
	itemKey: string,
	payload: unknown,
	definition: ReturnType<typeof probeOf>,
): string {
	const adapter =
		definition?.golden?.adapt ?? definition?.golden?.stabilityItemAdapter;
	if (adapter) {
		try {
			const adapted = adapter(payload, itemKey);
			if (adapted && typeof adapted === "object" && !Array.isArray(adapted)) {
				const spec = definition?.stability;
				const item = toStabilityItem(adapted, spec, "golden");
				const identityFields =
					typeof spec?.identity === "string" ? [spec.identity] : undefined;
				const discriminatorField = discriminatorFieldOf(spec);
				const display = displayOfItem(item, identityFields, discriminatorField);
				return display === itemKey ? itemKey : `${itemKey}: ${display}`;
			}
		} catch {
			/* fall back to raw payload display */
		}
	}
	const p = (payload ?? {}) as {
		label?: unknown;
		output?: { label?: unknown };
	};
	const label =
		typeof p.label === "string"
			? p.label
			: typeof p.output?.label === "string"
				? p.output.label
				: itemKey;
	return `${itemKey}: ${label}`;
}

export async function goldenSetOf(
	ctx: ApiContext,
	probeId: string,
): Promise<GoldenSetView | null> {
	const definition = probeOf(ctx, probeId);
	if (!definition) {
		const row = (
			await ctx.client.execute({
				sql: "SELECT hash FROM definitions WHERE id = ? AND kind = 'probe' LIMIT 1",
				args: [probeId],
			})
		).rows[0];
		if (!row) return null; // unknown probe → 404
	}
	const setName = definition?.golden?.set;
	if (!setName) return { versions: [], items: [] };
	const sets = (
		await ctx.client.execute({
			sql: `SELECT golden_id, version, status FROM golden_sets
			      WHERE name = ? ORDER BY version ASC`,
			args: [setName],
		})
	).rows;
	if (sets.length === 0) return { versions: [], items: [] };

	const versions: GoldenSetVersion[] = [];
	for (const set of sets) {
		const count = (
			await ctx.client.execute({
				sql: "SELECT count(*) AS n FROM golden_items WHERE golden_id = ?",
				args: [String(set.golden_id)],
			})
		).rows[0];
		versions.push({
			version: Number(set.version),
			status: String(set.status),
			itemsCount: Number(count?.n ?? 0),
		});
	}

	const latest = sets[sets.length - 1] as unknown as { golden_id: unknown };
	const rows = (
		await ctx.client.execute({
			sql: `SELECT gi.item_key,
			             CAST(gi.payload_json AS BLOB) AS payload_json,
			             typeof(gi.payload_json) AS payload_json_storage,
			             v.verdict, v.rationale, v.run_id
			      FROM golden_items gi
			      LEFT JOIN verdicts v ON v.verdict_id = gi.source_verdict_id
			      WHERE gi.golden_id = ? ORDER BY gi.item_key`,
			args: [String(latest.golden_id)],
		})
	).rows;
	const items: GoldenSetItem[] = rows.map((row) => {
		const itemKey = String(row.item_key);
		const payload = storedJson(
			decodeStoredBody(row.payload_json, row.payload_json_storage),
		);
		const verdict = row.verdict == null ? "" : String(row.verdict);
		return {
			text: itemText(itemKey, payload, definition),
			verdict: verdict.length > 0 ? verdict : "unreviewed",
			rationale: row.rationale == null ? "" : String(row.rationale),
			sourceRunId: row.run_id == null ? "" : String(row.run_id),
		};
	});
	return { versions, items };
}
