/**
 * Version diff read (R39, backend-gaps #5/#6).
 *
 * GET /api/probes/:id/versions/:hash/diff — the definition snapshot diff
 * versus the PREVIOUS registered version, from the persisted content_json
 * (same source as /versions). Classic LCS line diff over pretty-printed
 * JSON: context / added / removed, deterministic. The hash accepts the full
 * value or the 8-char prefix shown by /versions.
 *
 * contractIncomplete is honest per snapshot: Phase C persists
 * content_json.contract at registration; historical hashes without it carry
 * the partial-diff marker (stability/golden/checks/metrics not in snapshot).
 */
import type { Client } from "@libsql/client";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import type { ApiContext } from "./context";
import { probeVersionsOf } from "./probes";

export interface VersionDiffLine {
	kind: "added" | "removed" | "context";
	text: string;
}

export interface VersionDiffView {
	hash: string;
	label: string;
	date: string;
	summary: string;
	added: number;
	removed: number;
	lines: VersionDiffLine[];
	definition: unknown | null;
	contractIncomplete: boolean;
}

/** Classic LCS line diff — context / added / removed, deterministic.
 *  Same algorithm as the studio fixture (UI is the source of truth). */
export function diffLines(oldText: string, newText: string): VersionDiffLine[] {
	if (oldText === "" && newText === "") return [];
	if (oldText === newText)
		return newText
			.split("\n")
			.map((text) => ({ kind: "context" as const, text }));
	if (oldText === "")
		return newText
			.split("\n")
			.map((text) => ({ kind: "added" as const, text }));
	if (newText === "")
		return oldText
			.split("\n")
			.map((text) => ({ kind: "removed" as const, text }));
	const a = oldText.split("\n");
	const b = newText.split("\n");
	const n = a.length;
	const m = b.length;
	const dp: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] =
				a[i] === b[j]
					? dp[i + 1][j + 1] + 1
					: Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const out: VersionDiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ kind: "context", text: b[j] });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			out.push({ kind: "removed", text: a[i] });
			i++;
		} else {
			out.push({ kind: "added", text: b[j] });
			j++;
		}
	}
	while (i < n) out.push({ kind: "removed", text: a[i++] });
	while (j < m) out.push({ kind: "added", text: b[j++] });
	return out;
}

interface DefinitionRow {
	hash: unknown;
	version: unknown;
	created_at: unknown;
	content_json: unknown;
	content_json_storage: unknown;
}

async function definitionSnapshots(
	client: Client,
	probeId: string,
): Promise<DefinitionRow[]> {
	return (
		await client.execute({
			sql: `SELECT hash, version, created_at,
			             CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage
			      FROM definitions WHERE id = ? AND kind = 'probe'
			      ORDER BY created_at ASC`,
			args: [probeId],
		})
	).rows as unknown as DefinitionRow[];
}

export async function versionDiffOf(
	ctx: ApiContext,
	probeId: string,
	hashInput: string,
): Promise<VersionDiffView | null> {
	const rows = await definitionSnapshots(ctx.client, probeId);
	const idx = rows.findIndex(
		(row) =>
			String(row.hash) === hashInput ||
			String(row.hash).slice(0, 8) === hashInput,
	);
	if (idx < 0) return null;
	const row = rows[idx] as DefinitionRow;
	const prev = idx > 0 ? (rows[idx - 1] as DefinitionRow) : null;
	const content = (storedJson(
		decodeStoredBody(row.content_json, row.content_json_storage),
	) ?? {}) as Record<string, unknown>;
	const prevContent = prev
		? ((storedJson(
				decodeStoredBody(prev.content_json, prev.content_json_storage),
			) ?? {}) as Record<string, unknown>)
		: null;
	const lines = diffLines(
		prevContent ? JSON.stringify(prevContent, null, 2) : "",
		JSON.stringify(content, null, 2),
	);
	const hash8 = String(row.hash).slice(0, 8);
	// Labels/summaries come from the SAME derivation as /versions — one truth.
	const versions = await probeVersionsOf(ctx.client, probeId);
	const version = versions.find((v) => v.hash === hash8);
	return {
		hash: hash8,
		label: version?.label ?? `v${String(row.version)}`,
		date: String(row.created_at),
		summary: version?.changes ?? "initial import",
		added: lines.filter((line) => line.kind === "added").length,
		removed: lines.filter((line) => line.kind === "removed").length,
		lines,
		definition: content,
		contractIncomplete: content.contract == null,
	};
}
