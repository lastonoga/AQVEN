/**
 * Data-first Matrix Fields row derivation:
 * - ONE entity row set across field selections (selecting a field changes which
 *   per-rep values are displayed, never filtering rows by hardcoded literals).
 * - Zero hardcoded field names: primary identity, cluster target (`clusterBy`),
 *   and optional subset discriminator (`discriminatorField`) come from
 *   `PartitionSpec` and per-cell `fields` maps, with structural inference
 *   fallbacks only for legacy snapshots lacking `cell.fields`.
 */
import { formatFieldValueText } from "@/components/core";
import type { PartitionSpec, StabilityReport } from "@aqven/shared";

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
	state: ByItemRow["state"];
	present: number;
	cells: {
		rep: number;
		value: string | null;
		fields?: Record<string, string | null>;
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

interface PartitionRoles {
	primaryField: string | undefined;
	clusterField: string | undefined;
	discriminatorField: string | undefined;
	hasSubsetScope: boolean;
}

function inferPartitionRoles(opts: {
	byItem?: ByItemRow[];
	rawValues?: RawRow[];
	memberships: Membership[];
	fieldNames: string[];
	partition?: PartitionSpec | null;
	identityField?: string;
}): PartitionRoles {
	const {
		byItem = [],
		rawValues = [],
		memberships,
		fieldNames,
		partition,
		identityField,
	} = opts;

	// 1. Cluster field: explicit partition.clusterBy, or inferred on legacy snapshots
	//    where partition spec was omitted by matching m.clusters values against m.fields.
	let clusterField = partition?.clusterBy;
	if (!clusterField && partition === undefined && memberships.length > 0) {
		const clusterValues = new Set<string>();
		for (const m of memberships) {
			for (const c of m.clusters) {
				if (c != null) clusterValues.add(c);
			}
		}
		if (clusterValues.size > 0) {
			const candidateKeys =
				fieldNames.length > 0
					? fieldNames
					: Object.keys(memberships[0]?.fields ?? {});
			clusterField = candidateKeys.find(
				(k) =>
					memberships.some((m) => {
						const fv = formatFieldValueText(m.fields?.[k]);
						return fv != null && clusterValues.has(fv);
					}) &&
					!memberships.every(
						(m) => (formatFieldValueText(m.fields?.[k]) ?? "") === m.entityId,
					),
			);
		}
	}

	// 2. Discriminator field & subset scope
	let discriminatorField = partition?.discriminatorField;
	let hasSubsetScope = Boolean(partition?.of);
	if (
		partition === undefined &&
		memberships.length > 0 &&
		fieldNames.length > 1
	) {
		// Legacy caller omitted partition spec: detect constant non-identity field across memberships
		const candidateDisc = fieldNames.find((k) => {
			if (k === clusterField) return false;
			const distinct = new Set<string>();
			for (const m of memberships) {
				const fv = formatFieldValueText(m.fields?.[k]);
				if (fv != null && fv !== "") distinct.add(fv);
			}
			if (distinct.size !== 1) return false;
			const matchesEntityId = memberships.every(
				(m) => (formatFieldValueText(m.fields?.[k]) ?? "") === m.entityId,
			);
			return !matchesEntityId;
		});
		if (candidateDisc) {
			discriminatorField = candidateDisc;
			hasSubsetScope = true;
		}
	} else if (partition?.of && !discriminatorField && memberships.length > 0) {
		discriminatorField = fieldNames.find((k) =>
			memberships.every(
				(m) => (formatFieldValueText(m.fields?.[k]) ?? "") === partition.of,
			),
		);
	}

	// 3. Primary identity surface field
	let primaryField =
		identityField &&
		(fieldNames.length === 0 || fieldNames.includes(identityField))
			? identityField
			: undefined;
	if (!primaryField) {
		const sampleNames = new Set<string>([
			...byItem.map((r) => r.name),
			...rawValues.map((r) => r.name),
		]);
		const keysToCheck =
			fieldNames.length > 0
				? fieldNames
				: Object.keys(memberships[0]?.fields ?? {});
		if (memberships.length > 0 && keysToCheck.length > 0) {
			primaryField = keysToCheck.find(
				(k) =>
					k !== clusterField &&
					k !== discriminatorField &&
					memberships.some((m) => {
						const fv = formatFieldValueText(m.fields?.[k]);
						return fv != null && (fv === m.entityId || sampleNames.has(fv));
					}),
			);
		}
		if (!primaryField && rawValues.length > 0) {
			primaryField = keysToCheck.find((k) =>
				rawValues.some((r) =>
					r.cells.some(
						(c) =>
							c.candidate?.fields?.[k] != null &&
							c.candidate.fields[k] === c.candidate.value,
					),
				),
			);
		}
		if (!primaryField && fieldNames.length > 0) {
			primaryField =
				fieldNames.find(
					(k) => k !== clusterField && k !== discriminatorField,
				) ?? fieldNames[0];
		}
	}

	return { primaryField, clusterField, discriminatorField, hasSubsetScope };
}

function membershipDisplayLabel(
	m: Membership,
	primaryField: string | undefined,
): string {
	if (primaryField && m.fields?.[primaryField] != null) {
		return formatFieldValueText(m.fields[primaryField]) ?? m.entityId;
	}
	return m.entityId;
}

function cellForCluster(opts: {
	c: string | null;
	rep: number;
	field: string;
	fieldNames: string[];
	label: string;
	m: Membership;
	majority: string | null;
	roles: PartitionRoles;
}): FieldRow["cells"][number] {
	const { c, rep, field, fieldNames, label, m, majority, roles } = opts;
	const { primaryField, clusterField } = roles;
	if (field === "all") {
		return {
			rep,
			value: c == null ? null : label,
			multi: fieldNames.map((f) => ({
				field: f,
				value:
					f === primaryField
						? c == null
							? null
							: label
						: f === clusterField
							? c
							: c == null
								? null
								: (formatFieldValueText(m.fields?.[f]) ?? "—"),
			})),
		};
	}
	if (field === clusterField) {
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
				: field === primaryField
					? label
					: (formatFieldValueText(m.fields?.[field]) ?? "—"),
	};
}

function membershipRow(
	m: Membership,
	runs: RunRow[],
	field: string,
	fieldNames: string[],
	doneIndexByRunId: Map<string, number>,
	roles: PartitionRoles,
): FieldRow {
	const label = membershipDisplayLabel(m, roles.primaryField);
	const majority = majorityOf(m.clusters);
	if (runs.length === 0) {
		const present = m.clusters.filter((c) => c != null).length;
		return {
			entityId: m.entityId,
			name: label,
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
					label,
					m,
					majority,
					roles,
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
			label,
			m,
			majority,
			roles,
		});
	});
	return {
		entityId: m.entityId,
		name: label,
		state: present === runs.length ? "stable" : "flaky",
		present,
		cells,
	};
}

/** By item: ONE row per aligned entity across fields. Reads `cell.fields`
 *  directly when persisted on `byItem`, falling back to `memberships` only on
 *  legacy snapshots where `cell.fields` is absent. */
export function buildByItemRows(opts: {
	byItem: ByItemRow[];
	memberships: Membership[];
	runs: RunRow[];
	doneRunIds?: string[];
	field: string;
	fieldNames: string[];
	search: string;
	entityId?: string;
	partition?: PartitionSpec | null;
	identityField?: string;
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
		partition,
		identityField,
	} = opts;
	const doneIndexByRunId = buildDoneIndexByRunId(runs, doneRunIds);
	const roles = inferPartitionRoles({
		byItem,
		memberships,
		fieldNames,
		partition,
		identityField,
	});

	const rows = byItem.flatMap((row) => {
		const membership =
			memberships.length > 0
				? membershipForRaw(
						{
							goldenId: row.entityId,
							name: row.name,
							cells: row.cells.map((cell) => ({ ...cell, passedFraction: 0 })),
						},
						memberships,
						runs,
						doneRunIds,
						roles.primaryField,
					)
				: undefined;

		if (
			roles.hasSubsetScope &&
			memberships.length > 0 &&
			field !== "all" &&
			field !== roles.discriminatorField &&
			!membership
		) {
			return [];
		}

		const hasCellFields = row.cells.some((c) => c.fields !== undefined);
		if (hasCellFields) {
			if (field === "all") {
				const fieldMajorities = new Map<string, string | null>();
				for (const f of fieldNames) {
					fieldMajorities.set(
						f,
						majorityOf(row.cells.map((c) => c.fields?.[f] ?? null)),
					);
				}
				return [
					{
						...row,
						cells: row.cells.map((cell) => {
							const multi = fieldNames.map((f) => ({
								field: f,
								value: cell.fields?.[f] ?? null,
							}));
							const differs =
								cell.differsFromMajority ??
								multi.some((entry) => {
									const maj = fieldMajorities.get(entry.field);
									return (
										entry.value != null && maj != null && entry.value !== maj
									);
								});
							return {
								...cell,
								differsFromMajority: differs,
								multi,
							};
						}),
					},
				];
			}
			const colValues = row.cells.map((c) => c.fields?.[field] ?? null);
			const maj = majorityOf(colValues);
			return [
				{
					...row,
					cells: row.cells.map((cell) => {
						const val = cell.fields?.[field] ?? null;
						return {
							rep: cell.rep,
							value: val,
							fields: cell.fields,
							nearest: cell.nearest,
							differsFromMajority: val != null && maj != null && val !== maj,
						};
					}),
				},
			];
		}

		if (membership && field !== roles.primaryField) {
			const derived = membershipRow(
				membership,
				runs,
				field,
				fieldNames,
				doneIndexByRunId,
				roles,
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
									multi: cell.multi.map((entry) =>
										entry.field === roles.primaryField
											? {
													...entry,
													value:
														row.cells.find((c) => c.rep === cell.rep)?.value ??
														row.cells[index]?.value ??
														null,
												}
											: entry,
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
								value: f === roles.primaryField ? cell.value : null,
							})),
						};
					return field === roles.primaryField ? cell : { ...cell, value: null };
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

/** Resolve which membership a rawValues row belongs to: unique entityId first,
 *  then matching display field value, disambiguated by `runId`-aligned presence. */
export function membershipForRaw(
	row: RawRow,
	memberships: Membership[],
	runs: RunRow[] = [],
	doneRunIds?: string[],
	primaryField?: string,
): Membership | undefined {
	const resolvedPrimary =
		primaryField ??
		inferPartitionRoles({
			rawValues: [row],
			memberships,
			fieldNames: Object.keys(memberships[0]?.fields ?? {}),
		}).primaryField;
	const byId = memberships.filter((m) => m.entityId === row.goldenId);
	const candidates =
		byId.length > 0
			? byId
			: memberships.filter(
					(m) =>
						m.entityId === row.name ||
						(resolvedPrimary !== undefined &&
							(formatFieldValueText(m.fields?.[resolvedPrimary]) ?? "") ===
								row.name),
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

/** Raw values: reads per-rep `cell.candidate.fields[field]` first, falling back
 *  to `memberships` only when `cell.candidate` is absent on legacy snapshots. */
export function buildRawRows(opts: {
	rawValues: RawRow[];
	memberships: Membership[];
	runs: RunRow[];
	doneRunIds?: string[];
	field: string;
	fieldNames?: string[];
	search: string;
	entityId?: string;
	partition?: PartitionSpec | null;
	identityField?: string;
}): RawRow[] {
	const {
		rawValues,
		memberships,
		runs,
		doneRunIds,
		field,
		fieldNames = [],
		search,
		entityId,
		partition,
		identityField,
	} = opts;
	const doneIndexByRunId = buildDoneIndexByRunId(runs, doneRunIds);
	const inferredFields =
		fieldNames.length > 0
			? fieldNames
			: [
					...new Set([
						...rawValues.flatMap((r) =>
							r.cells.flatMap((c) => [
								...Object.keys(c.golden ?? {}),
								...Object.keys(c.candidate?.fields ?? {}),
							]),
						),
						...memberships.flatMap((m) => Object.keys(m.fields ?? {})),
					]),
				];
	const roles = inferPartitionRoles({
		rawValues,
		memberships,
		fieldNames: inferredFields,
		partition,
		identityField,
	});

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
	if (field === "all" || field === roles.primaryField) return base;
	return base.map((g) => {
		const m =
			memberships.length > 0
				? membershipForRaw(g, memberships, runs, doneRunIds, roles.primaryField)
				: undefined;
		const values = runs.map((run) => {
			const source = g.cells.find((cell) => cell.rep === run.rep);
			if (source?.candidate?.fields && field in source.candidate.fields) {
				return source.candidate.fields[field] ?? null;
			}
			if (!m) return null;
			const clusterIdx = doneIndexByRunId.get(run.runId);
			if (clusterIdx === undefined) return null;
			const c = m.clusters[clusterIdx] ?? null;
			return field === roles.clusterField
				? c
				: c == null
					? null
					: (formatFieldValueText(m.fields?.[field]) ?? "—");
		});
		const majority = majorityOf(values);
		const present = values.filter((v) => v != null && v === majority).length;
		const fraction = values.length > 0 ? present / values.length : 0;
		return {
			goldenId: g.goldenId,
			name: g.name,
			cells: runs.map((run, j) => {
				const source = g.cells.find((cell) => cell.rep === run.rep);
				return {
					rep: run.rep,
					value: values[j] ?? null,
					passedFraction: fraction,
					...(source?.golden ? { golden: source.golden } : {}),
					...(source?.candidate ? { candidate: source.candidate } : {}),
				};
			}),
		};
	});
}
