/**
 * GoldenBinding read (backend-gaps #17): file-first or journal set, through
 * the probe's REAL adapter + stability spec (loadGoldenItems) — item ids are
 * the real normalizeText(identity(fields)) slugs, never g0…g67.
 * `matched` is a per-run report property, NOT a binding property (§7.1).
 */
import { readFile } from "node:fs/promises";
import {
	type ContentDescriptor,
	type GoldenBinding,
	type GoldenItem,
	type GoldenTargets,
	collectLeafContentDescriptors,
} from "@aqven/shared";
import { z } from "zod";
import { type StabilityItem, loadGoldenItems } from "../stability";
import { probeOf } from "./context";
import type { ApiContext } from "./context";
import { discriminatorFieldOf, displayOfItem } from "./journal";

function toGoldenItem(
	item: StabilityItem,
	identityFields?: readonly string[],
	discriminatorField?: string,
): GoldenItem {
	return {
		id: item.id,
		name: displayOfItem(item, identityFields, discriminatorField),
		kind: String(item.fields.kind ?? ""),
		group: String(item.fields.group ?? ""),
		fields: item.fields,
	};
}

function goldenFieldContentOf(
	definition: ReturnType<typeof probeOf>,
): Record<string, ContentDescriptor> | undefined {
	const resultSchema = definition?.workflow?.result;
	if (!resultSchema) return undefined;
	try {
		const jsonSchema = z.toJSONSchema(resultSchema as z.ZodType);
		const map = collectLeafContentDescriptors(jsonSchema);
		const out: Record<string, ContentDescriptor> = {};
		for (const [key, desc] of map) {
			if (desc !== "conflict") out[key] = desc;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	} catch {
		return undefined;
	}
}

function goldenTargetsOf(
	binding: NonNullable<ReturnType<typeof probeOf>>["golden"],
): GoldenTargets | undefined {
	const raw = (binding as { targets?: unknown } | undefined)?.targets;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const targets: GoldenTargets = {};
	for (const k of ["recall", "precision", "f1", "ari"] as const) {
		if (typeof rec[k] === "number" && Number.isFinite(rec[k])) {
			targets[k] = rec[k];
		}
	}
	return Object.keys(targets).length > 0 ? targets : undefined;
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
	const identityFields =
		typeof spec?.identity === "string" ? [spec.identity] : undefined;
	const discriminatorField = discriminatorFieldOf(spec);
	const targets = goldenTargetsOf(binding);
	const fieldContent = goldenFieldContentOf(definition);
	const extraMeta = {
		...(targets ? { targets } : {}),
		...(fieldContent ? { fieldContent } : {}),
	};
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
			const draftRow = (
				await ctx.client.execute({
					sql: `SELECT golden_id, name, version, status, created_at FROM golden_sets
					      WHERE name = ?
					      ORDER BY version DESC LIMIT 1`,
					args: [binding.set],
				})
			).rows[0];
			if (draftRow) {
				const countRow = (
					await ctx.client.execute({
						sql: "SELECT COUNT(*) AS n FROM golden_items WHERE golden_id = ?",
						args: [draftRow.golden_id],
					})
				).rows[0];
				const draftStatus = String(draftRow.status);
				return {
					bound: true,
					kind: "set",
					target: `golden_set: ${binding.set}`,
					goldenId: String(draftRow.golden_id),
					...(draftStatus.length > 0 ? { status: draftStatus } : {}),
					asOf: `v${Number(draftRow.version)}`,
					itemsCount: Number(countRow?.n ?? 0),
					items: [],
					...extraMeta,
					deriveStatus: "no_golden_items",
				};
			}
			return {
				bound: true,
				kind: "set",
				target: `golden_set: ${binding.set}`,
				itemsCount: 0,
				items: [],
				...extraMeta,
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
			goldenId: String(setRow.golden_id),
			...(status.length > 0 ? { status } : {}),
			asOf: `v${Number(setRow.version)}`,
			itemsCount: items.length,
			items: items.map((item) =>
				toGoldenItem(item, identityFields, discriminatorField),
			),
			...extraMeta,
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
				...extraMeta,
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
				...(status.length > 0 ? { status } : {}),
				...(typeof meta.asOf === "string" ? { asOf: meta.asOf } : {}),
				itemsCount: items.length,
				fileAvailable: true,
				items: items.map((item) =>
					toGoldenItem(item, identityFields, discriminatorField),
				),
				...extraMeta,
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
				...extraMeta,
				deriveStatus: "itemize_error",
			};
		}
	}
	return { bound: false, kind: "file", deriveStatus: "no_golden_binding" };
}
