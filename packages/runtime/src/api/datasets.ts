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
import { decodeStoredBody, storedJson } from "../journal-read/dto";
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
		const meta = datasetMeta(ref);
		const isRunResult = ref.startsWith(".aqven/runs/");
		return {
			ref,
			label: `${meta.label} · ${meta.note}`,
			note: meta.note,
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

/** Generic preview structure over top-level arrays — zero domain field hardcodes. */
export function previewStructure(
	parsed: unknown,
	ref: string,
): { items: number; fields: string[]; source: string } {
	if (Array.isArray(parsed)) {
		const sample = parsed.find(
			(el): el is Record<string, unknown> =>
				!!el && typeof el === "object" && !Array.isArray(el),
		);
		return {
			items: parsed.length,
			fields: sample ? Object.keys(sample) : [],
			source: ref,
		};
	}
	const record =
		parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: null;
	if (!record) {
		return { items: 0, fields: [], source: ref };
	}
	let items = 0;
	if (Array.isArray(record.items)) {
		items = record.items.length;
	} else {
		const topArrays = Object.values(record).filter((v): v is unknown[] =>
			Array.isArray(v),
		);
		if (topArrays.length > 0) {
			const primary = topArrays[0] as unknown[];
			// If top-level array holds batch envelopes `{ output: { <key>: [...] } }`, sum child items generically.
			const batchCounts = primary.map((el) => {
				if (!el || typeof el !== "object" || Array.isArray(el)) return null;
				const out = (el as { output?: unknown }).output;
				if (!out || typeof out !== "object" || Array.isArray(out)) return null;
				const childArr = Object.values(out as Record<string, unknown>).find(
					(v): v is unknown[] => Array.isArray(v),
				);
				return childArr ? childArr.length : null;
			});
			items =
				batchCounts.every((c): c is number => c !== null) &&
				batchCounts.length > 0
					? batchCounts.reduce((a, b) => a + b, 0)
					: primary.length;
		}
	}
	return {
		items,
		fields: Object.keys(record),
		source: ref,
	};
}

async function resolveDatasetInputSchema(
	client: Client,
	matchingRuns: RunRecord[],
): Promise<unknown | undefined> {
	for (const run of matchingRuns) {
		const row = (
			await client.execute({
				sql: `SELECT CAST(content_json AS BLOB) AS content_json,
				             typeof(content_json) AS content_json_storage
				      FROM definitions WHERE hash = ? LIMIT 1`,
				args: [run.probeHash],
			})
		).rows[0] as unknown as Row | undefined;
		if (!row) continue;
		const content = storedJson(
			decodeStoredBody(row.content_json, row.content_json_storage),
		) as Record<string, unknown> | null;
		const workflow = content?.workflow as { input?: unknown } | undefined;
		if (workflow?.input !== undefined && workflow.input !== null) {
			return workflow.input;
		}
		const contract = content?.contract as { inputSchema?: unknown } | undefined;
		if (contract?.inputSchema !== undefined && contract.inputSchema !== null) {
			return contract.inputSchema;
		}
	}
	return undefined;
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
	const matchingRuns = index.filter((run) => run.datasetRef === ref);
	const inputSchema = await resolveDatasetInputSchema(client, matchingRuns);
	return {
		...summary,
		...(inputSchema !== undefined ? { inputSchema } : {}),
		preview,
		runsUsing: matchingRuns.map((run) => ({
			runId: run.id,
			probeId: run.probeId,
			status: run.status as DatasetDetail["runsUsing"][number]["status"],
		})),
	};
}

export { paginate };
