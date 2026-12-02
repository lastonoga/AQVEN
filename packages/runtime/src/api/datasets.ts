/**
 * Dataset catalog + detail (backend-gaps #18/#20): DISTINCT runs.dataset_ref
 * + real usage counts + preview JSON (full file, no cap) + human label +
 * runsUsing. The golden file is a BINDING, not a dataset_ref (§5.11) — it
 * never appears in this catalog. Server-side search/type filter/pagination.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DatasetDetail, DatasetSummary } from "@aqven/shared";
import type { Client } from "@libsql/client";
import { type RunRecord, datasetMeta, paginate } from "./journal";

type Row = Record<string, unknown>;

export async function datasetCatalog(
	client: Client,
): Promise<DatasetSummary[]> {
	const rows = (
		await client.execute(`
			SELECT dataset_ref AS ref, count(*) AS runs,
			       count(DISTINCT probe_id) AS probes,
			       max(started_at) AS lastUsed
			FROM runs GROUP BY dataset_ref ORDER BY runs DESC, ref`)
	).rows as unknown as Row[];
	return rows.map((row) => {
		const ref = String(row.ref);
		const isRunResult = ref.startsWith(".aqven/runs/");
		return {
			ref,
			label: `${datasetMeta(ref).label} · ${datasetMeta(ref).note}`,
			type: isRunResult ? "run result" : "dataset",
			runs: Number(row.runs),
			probes: Number(row.probes),
			lastUsed: String(row.lastUsed),
			...(isRunResult ? { sourceProbeId: ref.split("/")[2] } : {}),
		};
	});
}

export function filterDatasets(
	items: DatasetSummary[],
	query: { q?: string; type?: string },
): DatasetSummary[] {
	let out = items;
	if (query.type === "dataset" || query.type === "run result") {
		out = out.filter((item) => item.type === query.type);
	}
	if (query.q) {
		const q = query.q.toLowerCase();
		out = out.filter(
			(item) =>
				item.label.toLowerCase().includes(q) ||
				item.ref.toLowerCase().includes(q),
		);
	}
	return out;
}

/** Preview structure heuristic — the loadDatasetPreview mechanic (Phase A
 *  extraction): count items in the known envelope shapes. */
function previewStructure(
	parsed: unknown,
	ref: string,
): { items: number; fields: string[]; source: string } {
	const record =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	const arrayOf = (value: unknown): unknown[] | null =>
		Array.isArray(value) ? value : null;
	const items = Array.isArray(parsed)
		? parsed.length
		: (arrayOf(record?.items)?.length ??
			arrayOf(record?.zones)?.length ??
			arrayOf(record?.mentions)?.length ??
			arrayOf(record?.preview)?.length ??
			(arrayOf(record?.batchResults)
				? (
						record?.batchResults as Array<{ output?: { mentions?: unknown[] } }>
					).reduce(
						(sum, batch) => sum + (batch?.output?.mentions?.length ?? 0),
						0,
					)
				: null) ??
			arrayOf(record?.pages)?.length ??
			0);
	return {
		items,
		fields: record ? Object.keys(record) : [],
		source: ref,
	};
}

export async function datasetDetailOf(
	client: Client,
	ref: string,
	index: RunRecord[],
): Promise<DatasetDetail | null> {
	const catalog = await datasetCatalog(client);
	const summary = catalog.find((entry) => entry.ref === ref);
	if (!summary) return null;
	const absolute = path.resolve(ref);
	let preview: DatasetDetail["preview"] = { exists: false };
	try {
		const text = await readFile(absolute, "utf8");
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(text);
		} catch {
			/* non-JSON source — structure-only preview */
		}
		preview = {
			exists: true,
			...(parsed != null ? { json: parsed } : {}),
			structure: previewStructure(parsed, ref),
		};
	} catch {
		/* ENOENT — honest exists:false */
	}
	return {
		...summary,
		preview,
		runsUsing: index
			.filter((run) => run.datasetRef === ref)
			.map((run) => ({
				runId: run.id,
				probeId: run.probeId,
				status: run.status as DatasetDetail["runsUsing"][number]["status"],
			})),
	};
}

export { paginate };
