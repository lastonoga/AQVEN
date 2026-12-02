/**
 * Fields row derivation (owner @267, R78): ONE row set — the zone compare
 * universe — for EVERY field. The field selector changes only WHICH field
 * the per-rep cells show, never which rows exist (a selector that filters
 * rows by kind/membership is the defect this module replaces). Group-kind
 * reference rows never reach here: the mapper excludes them from fieldsData
 * (they feed the Partition tab).
 *
 * Row source: the partition memberships ARE the per-entity records (fields
 * {name,kind,group} + per-rep group clusters, one row per aligned entity).
 * Display entityIds can COLLIDE (same-named zones in different groups —
 * real 0801: two «Питьевая галерея «Пятитысячник»»), so rows are never
 * joined through a display-id Map: byItem renders each membership directly,
 * and rawValues rows pick the membership whose per-rep presence pattern
 * matches their cells. `runs` must be the ACTIVE runs (superseded excluded,
 * owner @245) — clusters align to the active rep grid.
 *
 * Per-rep values: name → the entity name when present (byItem) / the
 * persisted matched-item cells (rawValues); group → memberships.clusters;
 * kind/other → memberships.fields. Pure + data-first so the mechanics are
 * unit-testable without a DOM (field-rows.test.ts).
 */
import type { StabilityReport } from "@aqven/shared";

export type RawRow = StabilityReport["fieldsData"]["rawValues"][number];
export type ByItemRow = StabilityReport["fieldsData"]["byItem"][number];
export type Membership = NonNullable<
	StabilityReport["partitionReport"]
>["memberships"][number];
export type RunRow = StabilityReport["runs"][number];

/** By-item row for ANY field; `multi` carries all fields at once. */
export type FieldRow = {
	entityId: string;
	name: string;
	state: "stable" | "flaky";
	present: number;
	cells: {
		rep: number;
		value: string | null;
		nearest?: boolean;
		differsFromMajority?: boolean;
		multi?: { field: string; value: string | null }[];
	}[];
};

export function majorityOf(clusters: (string | null)[]): string | null {
	const counts = new Map<string, number>();
	for (const c of clusters)
		if (c != null) counts.set(c, (counts.get(c) ?? 0) + 1);
	let best: string | null = null;
	let n = 0;
	for (const [c, k] of counts)
		if (k > n) {
			n = k;
			best = c;
		}
	return best;
}

const matchesSearch = (name: string, search: string) =>
	!search || name.toLowerCase().includes(search.toLowerCase());

/** Build runId → cluster index map for `partitionReport.memberships[i].clusters`,
 *  which is indexed ONLY by `done` runs (`partitionReport.heatmap.runIds`).
 *  When `doneRunIds` is omitted, infer from `runs` with `status === "done"`. */
export function buildDoneIndexByRunId(
	runs: RunRow[],
	doneRunIds?: string[],
): Map<string, number> {
	if (doneRunIds !== undefined) {
		return new Map(doneRunIds.map((id, i) => [id, i]));
	}
	const doneIds = runs.filter((r) => r.status === "done").map((r) => r.runId);
	const ids = doneIds.length > 0 ? doneIds : runs.map((r) => r.runId);
	return new Map(ids.map((id, i) => [id, i]));
}

function cellForCluster(opts: {
	c: string | null;
	rep: number;
	field: string;
	fieldNames: string[];
	name: string;
	m: Membership;
	majority: string | null;
}): FieldRow["cells"][number] {
	const { c, rep, field, fieldNames, name, m, majority } = opts;
	if (field === "all") {
		return {
			rep,
			value: c == null ? null : name,
			multi: fieldNames.map((f) => ({
				field: f,
				value:
					f === "name"
						? c == null
							? null
							: name
						: f === "group"
							? c
							: c == null
								? null
								: String(m.fields?.[f] ?? "—"),
			})),
		};
	}
	if (field === "group") {
		return {
			rep,
			value: c,
			differsFromMajority: c != null && majority != null && c !== majority,
		};
	}
	return {
		rep,
		value:
			c == null
				? null
				: field === "name"
					? name
					: String(m.fields?.[field] ?? "—"),
	};
}

/** One membership → one row, per-rep cells aligned by `runId` across `runs`. */
function membershipRow(
	m: Membership,
	runs: RunRow[],
	field: string,
	fieldNames: string[],
	doneIndexByRunId: Map<string, number>,
): FieldRow {
	const name = String(m.fields?.name ?? m.entityId);
	const majority = majorityOf(m.clusters);
	if (runs.length === 0) {
		const present = m.clusters.filter((c) => c != null).length;
		return {
			entityId: m.entityId,
			name,
			state:
				m.clusters.length > 0 && present === m.clusters.length
					? "stable"
					: "flaky",
			present,
			cells: m.clusters.map((c, j) =>
				cellForCluster({
					c,
					rep: j + 1,
					field,
					fieldNames,
					name,
					m,
					majority,
				}),
			),
		};
	}
	let present = 0;
	const cells = runs.map((run) => {
		const clusterIdx = doneIndexByRunId.get(run.runId);
		const c =
			clusterIdx !== undefined ? (m.clusters[clusterIdx] ?? null) : null;
		if (c != null) present += 1;
		return cellForCluster({
			c,
			rep: run.rep,
			field,
			fieldNames,
			name,
			m,
			majority,
		});
	});
	return {
		entityId: m.entityId,
		name,
		state: present === runs.length ? "stable" : "flaky",
		present,
		cells,
	};
}

/** By item: ONE row per zone entity for every field. With memberships each
 *  aligned entity renders its OWN record (colliding display names keep both
 *  rows — never a Map join); without them the persisted byItem rows render
 *  the name cells (derived fields then show the honest no-data block). */
export function buildByItemRows(opts: {
	byItem: ByItemRow[];
	memberships: Membership[];
	runs: RunRow[];
	doneRunIds?: string[];
	field: string;
	fieldNames: string[];
	search: string;
	/** Exact Issues deep-link identity; `#field` suffixes remain associated. */
	entityId?: string;
}): FieldRow[] {
	const {
		byItem,
		memberships,
		runs,
		doneRunIds,
		field,
		fieldNames,
		search,
		entityId,
	} = opts;
	const doneIndexByRunId = buildDoneIndexByRunId(runs, doneRunIds);
	// R85: rows + verdicts come from the canonical byItem DTO. Memberships only
	// enrich per-field values; they no longer replace the entity universe or
	// recompute stable/flaky from a different (partition-presence) rule.
	const rows = byItem.flatMap((row) => {
		const membership = membershipForRaw(
			{
				goldenId: row.entityId,
				name: row.name,
				cells: row.cells.map((cell) => ({ ...cell, passedFraction: 0 })),
			},
			memberships,
			runs,
			doneRunIds,
		);
		// R84: with a declared partition, measured fields use its compare
		// entities. kind/All still span every canonical entity. No memberships
		// means no partition (or legacy payload) and therefore no filtering.
		if (
			memberships.length > 0 &&
			field !== "all" &&
			field !== "kind" &&
			!membership
		)
			return [];
		if (membership && field !== "name") {
			const derived = membershipRow(
				membership,
				runs,
				field,
				fieldNames,
				doneIndexByRunId,
			);
			return [
				{
					...derived,
					entityId: row.entityId,
					name: row.name,
					state: row.state,
					present: row.present,
					cells: derived.cells.map((cell, index) => ({
						...cell,
						...(field === "all" && cell.multi
							? {
									multi: cell.multi.map((value) =>
										value.field === "name"
											? {
													...value,
													value:
														row.cells.find((c) => c.rep === cell.rep)?.value ??
														row.cells[index]?.value ??
														null,
												}
											: value,
									),
								}
							: {}),
					})),
				},
			];
		}
		return [
			{
				...row,
				cells: row.cells.map((cell) => {
					if (field === "all")
						return {
							...cell,
							multi: fieldNames.map((f) => ({
								field: f,
								value: f === "name" ? cell.value : null,
							})),
						};
					// Name cells are persisted directly on byItem. Without a membership
					// another field has no persisted value — honest null, not its name.
					return field === "name" ? cell : { ...cell, value: null };
				}),
			},
		];
	});
	return rows.filter(
		(r) =>
			matchesSearch(r.name, search) &&
			(!entityId ||
				r.entityId === entityId ||
				r.entityId.startsWith(`${entityId}#`)),
	);
}

/** The membership a rawValues row belongs to: unique entity ID first, then
 *  display name, with `runId`-aligned per-rep presence disambiguating
 *  same-named entities even when some active runs errored. */
export function membershipForRaw(
	row: RawRow,
	memberships: Membership[],
	runs: RunRow[] = [],
	doneRunIds?: string[],
): Membership | undefined {
	const byId = memberships.filter((m) => m.entityId === row.goldenId);
	const candidates =
		byId.length > 0
			? byId
			: memberships.filter(
					(m) =>
						m.entityId === row.name ||
						String(m.fields?.name ?? "") === row.name,
				);
	if (candidates.length <= 1) return candidates[0];
	const doneIndexByRunId = buildDoneIndexByRunId(runs, doneRunIds);
	const alignedChecks: { clusterIdx: number; present: boolean }[] = [];
	for (const run of runs) {
		const clusterIdx = doneIndexByRunId.get(run.runId);
		if (clusterIdx === undefined) continue;
		const cell = row.cells.find((c) => c.rep === run.rep);
		alignedChecks.push({ clusterIdx, present: cell?.value != null });
	}
	if (alignedChecks.length > 0) {
		return (
			candidates.find((m) =>
				alignedChecks.every(
					({ clusterIdx, present }) =>
						clusterIdx < m.clusters.length &&
						(m.clusters[clusterIdx] != null) === present,
				),
			) ?? candidates[0]
		);
	}
	const pattern = row.cells.map((c) => c.value != null);
	return (
		candidates.find(
			(m) =>
				m.clusters.length === pattern.length &&
				m.clusters.every((c, j) => (c != null) === pattern[j]),
		) ?? candidates[0]
	);
}

/** Raw values: the SAME fd.rawValues rows for every field — no row filter
 *  by kind or membership (owner @267). A zone row without a membership
 *  (reference-only, never observed in runs) keeps its row with honest null
 *  cells for derived fields.
 *
 *  Between-runs heat (owner @278): passedFraction = the presence fraction —
 *  the share of reps whose value is present (equal to the row's majority
 *  value), NOT a golden gate. name/all use the backend embedding-gated
 *  fraction (cells.passedFraction); derived fields (group/kind) compute the
 *  presence fraction from the membership's per-rep values (exact equality
 *  on the crisp-resolved displays — kind is an exact field; the embedding
 *  gate for features fields is applied upstream by the partition resolver).
 *  The Vs-golden mode uses cells.golden instead and is unaffected. */
export function buildRawRows(opts: {
	rawValues: RawRow[];
	memberships: Membership[];
	runs: RunRow[];
	doneRunIds?: string[];
	field: string;
	search: string;
	/** Exact Issues deep-link identity (golden/run-cluster id). */
	entityId?: string;
}): RawRow[] {
	const { rawValues, memberships, runs, doneRunIds, field, search, entityId } =
		opts;
	const doneIndexByRunId = buildDoneIndexByRunId(runs, doneRunIds);
	// R84: the mapper projects the existing partition.of compare universe into
	// per-cell golden gates. A row with no gate for the selected field is
	// outside that field's golden comparison universe. If the whole payload
	// has no such gate, keep the legacy no-data control instead of hiding all
	// rows merely because an old report predates run_golden persistence.
	const hasFieldGate =
		field !== "all" &&
		rawValues.some((row) =>
			row.cells.some((cell) => cell.golden?.[field] !== undefined),
		);
	const base = rawValues.filter(
		(row) =>
			matchesSearch(row.name, search) &&
			(!entityId || row.goldenId === entityId) &&
			(!hasFieldGate ||
				row.cells.some((cell) => cell.golden?.[field] !== undefined)),
	);
	if (field === "all" || field === "name") return base;
	return base.map((g) => {
		const m = membershipForRaw(g, memberships, runs, doneRunIds);
		const values = runs.map((run) => {
			const source = g.cells.find((cell) => cell.rep === run.rep);
			const candidate = source?.candidate?.fields[field];
			if (candidate != null) return candidate;
			if (!m) return null;
			const clusterIdx = doneIndexByRunId.get(run.runId);
			if (clusterIdx === undefined) return null;
			const c = m.clusters[clusterIdx] ?? null;
			return field === "group"
				? c
				: c == null
					? null
					: String(m.fields?.[field] ?? "—");
		});
		const majority = majorityOf(values);
		const present = values.filter((v) => v != null && v === majority).length;
		const fraction = values.length > 0 ? present / values.length : 0;
		return {
			goldenId: g.goldenId,
			name: g.name,
			cells: runs.map((run, j) => ({
				rep: run.rep,
				value: values[j],
				passedFraction: fraction,
			})),
		};
	});
}
