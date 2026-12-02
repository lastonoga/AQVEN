/**
 * GoldenBinding read (backend-gaps #17): file-first or journal set, through
 * the probe's REAL adapter + stability spec (loadGoldenItems) — item ids are
 * the real normalizeText(identity(fields)) slugs, never g0…g67.
 * `matched` is a per-run report property, NOT a binding property (§7.1).
 */
import { readFile } from "node:fs/promises";
import { GOLDEN_SET_STATUSES, type GoldenSetStatus, isOneOf } from "@aqven/db";
import type { GoldenBinding, GoldenItem } from "@aqven/shared";
import { type StabilityItem, loadGoldenItems } from "../stability";
import { probeOf } from "./context";
import type { ApiContext } from "./context";
import { displayOfFields } from "./journal";

function toGoldenItem(item: StabilityItem): GoldenItem {
	return {
		id: item.id,
		name: displayOfFields(item.fields, item.id),
		kind: String(item.fields.kind ?? ""),
		group: String(item.fields.group ?? ""),
	};
}

export async function goldenBindingOf(
	ctx: ApiContext,
	probeId: string,
): Promise<GoldenBinding> {
	const definition = probeOf(ctx, probeId);
	if (!definition) {
		return { bound: false, kind: "file", deriveStatus: "no_probe" };
	}
	const binding = definition.golden;
	if (!binding) {
		return { bound: false, kind: "file", deriveStatus: "no_golden_binding" };
	}
	const spec = definition.stability;
	if (binding.set) {
		const setRow = (
			await ctx.client.execute({
				sql: `SELECT golden_id, name, version, status, created_at FROM golden_sets
				      WHERE name = ? AND status = 'approved'
				      ORDER BY version DESC LIMIT 1`,
				args: [binding.set],
			})
		).rows[0];
		if (!setRow) {
			return {
				bound: true,
				kind: "set",
				target: `golden_set: ${binding.set}`,
				itemsCount: 0,
				items: [],
				deriveStatus: "no_golden_items",
			};
		}
		const rows = await ctx.client.execute({
			sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ? ORDER BY item_key",
			args: [setRow.golden_id],
		});
		const items = await loadGoldenItems(
			binding,
			async () => rows.rows as never,
			spec,
		);
		const status = String(setRow.status);
		return {
			bound: true,
			kind: "set",
			target: `golden_set: ${binding.set}`,
			...(isOneOf(GOLDEN_SET_STATUSES, status)
				? { status: status as GoldenSetStatus }
				: {}),
			asOf: `v${Number(setRow.version)}`,
			itemsCount: items.length,
			items: items.map(toGoldenItem),
		};
	}
	if (binding.file) {
		let source: string;
		try {
			source = await readFile(binding.file, "utf8");
		} catch {
			return {
				bound: true,
				kind: "file",
				target: binding.file,
				fileAvailable: false,
				itemsCount: 0,
				items: [],
				deriveStatus: "no_golden_items",
			};
		}
		let meta: { asOf?: unknown; status?: unknown } = {};
		try {
			const parsed = JSON.parse(source) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				meta = parsed as { asOf?: unknown; status?: unknown };
			}
		} catch {
			/* non-JSON meta — items load below decides availability */
		}
		try {
			const items = await loadGoldenItems(binding, undefined, spec);
			const status = typeof meta.status === "string" ? meta.status : "";
			return {
				bound: true,
				kind: "file",
				target: binding.file,
				...(isOneOf(GOLDEN_SET_STATUSES, status)
					? { status: status as GoldenSetStatus }
					: {}),
				...(typeof meta.asOf === "string" ? { asOf: meta.asOf } : {}),
				itemsCount: items.length,
				fileAvailable: true,
				items: items.map(toGoldenItem),
				...(items.length === 0
					? { deriveStatus: "no_golden_items" as const }
					: {}),
			};
		} catch {
			return {
				bound: true,
				kind: "file",
				target: binding.file,
				fileAvailable: true,
				itemsCount: 0,
				items: [],
				deriveStatus: "itemize_error",
			};
		}
	}
	return { bound: false, kind: "file", deriveStatus: "no_golden_binding" };
}
