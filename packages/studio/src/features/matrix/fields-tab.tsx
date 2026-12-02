import {
	Card,
	type Column,
	DataTable,
	FilterChips,
	type HeatCell,
	KeyValue,
	LegendRow,
	SearchInput,
	Segmented,
	StateBlock,
	Tip,
} from "@/components/core";
import { TONE_BADGE_SOFT } from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { QUEUED_LEGEND_ITEM, QUEUED_META } from "@/components/viz";
import { RunOnlyTable } from "@/features/shared/golden-tables";
import { EntityDrawer } from "@/features/shared/item-drawer";
import { fmtPct, fmtScore } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StabilityReport } from "@aqven/shared";
/**
 * Matrix Fields tab (§1.5, R11/R12/R16/R35/R44): By item / Raw values
 * (whole-cell heat). R44: FIELD selector (All + every probe field, data-first
 * from matchingRules.gates, 1…N).
 *
 * R78 (owner @267/@260): Fields = ONLY field comparison between runs over
 * the zone compare universe. The selector picks WHICH field the per-rep
 * cells show — ONE row set for every field, never a row filter by kind.
 * Group-kind reference rows are excluded upstream (mapper fieldsData);
 * grouping/co-membership lives in the Partition tab only.
 *
 * R79 (owner @304): the Between-runs first column is a plain «Entity» —
 * no golden-set framing even when a golden set is bound; «Golden value» +
 * provenance stays in Vs golden only. By item is «Entity» as well.
 *
 * R80 (owner @310/@318/@321): Between runs and Vs golden are TWO DIFFERENT
 * things. Between runs per-field Raw values = the VALUE-CLUSTER universe
 * (fieldsData.betweenValues, derive-persisted): rows = ALL values of the
 * selected field from ALL reps incl run-only, embedding-aligned (exact for
 * exact fields); first column = canonical majority value (NEVER Entity or
 * Reference, even with a golden bound); rep cells = surface form or absent;
 * presence «k/N» under the value; heat = presence fraction. field=group →
 * rows are group VALUES (Лечение/Питание…), not zones. Between runs «All» =
 * entity-aligned matcher clusters with multi-field cells (owner @318 —
 * objects to compare), reusing the byItem rows/columns. Vs golden stays
 * golden-keyed AND always shows the model's output: a failed gate displays
 * the nearest candidate surface + warning score vs gate (owner @318), and
 * All fields shows per-field values + pass/fail badges even on fail.
 *
 * R67 (owner @52): columns span the FULL planned grid Rep 1…repeatsPlanned
 * (fallback runs.length); reps without a run show grey «queued» cells.
 * R68 (owner @52): Show all is INLINE expand (RunOnlyTable pattern), no drawer.
 * R69 (owner @52): Raw values has a comparison MODE — «Between runs» (values
 * across reps, heat = agreement with the reference) and «Vs golden» (first
 * column = the GOLDEN value with visible provenance; rep cells heat by the
 * persisted cells.golden[field].passed/score vs the gate). Old reports without
 * cells.golden → honest no-data marker + recompute hint. No golden binding →
 * Between runs only + note. No invented numbers: persisted data only.
 *
 * Per-field values are derived from the persisted DTO (field-rows.ts):
 * name → fieldsData cells; group → partitionReport.memberships clusters
 * (null = absent); kind/other → membership object fields.
 */
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import { useSearchParams } from "react-router-dom";
import {
	type BetweenRow,
	betweenRawSource,
	buildBetweenRows,
	readBetweenValues,
} from "./between-rows";
import {
	type FieldRow,
	type RawRow,
	buildByItemRows,
	buildDoneIndexByRunId,
	buildRawRows,
	membershipForRaw,
} from "./field-rows";
import { presenceHeatBg, presenceHeatGradient } from "./presence-heat";
import { candidateOf, goldenDisplayValue } from "./raw-candidate";

const PREVIEW_N = 8;

type RawCell = RawRow["cells"][number];

/** Grey disabled placeholder for a planned repeat with no run yet (R67). */
function QueuedCell({ rep }: { rep: number }) {
	return (
		<Tip content={`Rep ${rep}: queued — not run yet`}>
			<span
				aria-label={`Rep ${rep}: queued — not run yet`}
				style={QUEUED_META.style}
				className="inline-block size-4 rounded-[4px] border opacity-70"
			/>
		</Tip>
	);
}

const DASH = <span className="text-muted-foreground">—</span>;

export function updateFieldsSearchParams(
	prev: URLSearchParams,
	patch: {
		q?: string | null;
		entity?: string | null;
		field?: string | null;
		view?: string | null;
		mode?: string | null;
	},
): URLSearchParams {
	const next = new URLSearchParams(prev);
	const keys = ["q", "entity", "field", "view", "mode"] as const;
	for (const key of keys) {
		if (!(key in patch)) continue;
		const val = patch[key];
		if (val == null || val === "") next.delete(key);
		else next.set(key, val);
	}
	return next;
}

export function FieldsTab({ report }: { report: StabilityReport }) {
	const [searchParams, setSearchParams] = useSearchParams();
	const queryView = searchParams.get("view");
	const queryField = searchParams.get("field");
	const querySearch = searchParams.get("q");
	const queryMode = searchParams.get("mode");
	const queryEntity = searchParams.get("entity") ?? "";
	const [view, setView] = useState(queryView === "raw" ? "raw" : "byItem");
	const [field, setField] = useState(queryField ?? "all");
	const [search, setSearch] = useState(querySearch ?? "");
	const [pinnedEntity, setPinnedEntity] = useState(queryEntity);
	const [expanded, setExpanded] = useState(false);
	const [entityId, setEntityId] = useState<string | null>(null);
	const [mode, setMode] = useState<"between" | "golden">(
		queryMode === "golden" ? "golden" : "between",
	);
	// R85 Issues deep links update the URL without remounting the tab.
	useEffect(() => {
		if (queryView === "raw" || queryView === "byItem") setView(queryView);
		if (queryField) setField(queryField);
		setSearch(querySearch ?? "");
		setPinnedEntity(queryEntity);
		if (queryMode === "golden" || queryMode === "between") setMode(queryMode);
	}, [queryView, queryField, querySearch, queryMode, queryEntity]);

	const handleSearchChange = useCallback(
		(next: string) => {
			setSearch(next);
			setPinnedEntity("");
			setSearchParams(
				(prev) =>
					updateFieldsSearchParams(prev, {
						q: next.length > 0 ? next : null,
						entity: null,
					}),
				{ replace: true },
			);
		},
		[setSearchParams],
	);

	const handleViewChange = useCallback(
		(nextView: string) => {
			const normalized = nextView === "raw" ? "raw" : "byItem";
			setView(normalized);
			setSearchParams(
				(prev) => updateFieldsSearchParams(prev, { view: normalized }),
				{ replace: true },
			);
		},
		[setSearchParams],
	);

	const handleModeChange = useCallback(
		(nextMode: "between" | "golden") => {
			setMode(nextMode);
			setSearchParams(
				(prev) => updateFieldsSearchParams(prev, { mode: nextMode }),
				{ replace: true },
			);
		},
		[setSearchParams],
	);

	const handleFieldChange = useCallback(
		(nextField: string) => {
			setField(nextField);
			setPinnedEntity("");
			setSearchParams(
				(prev) =>
					updateFieldsSearchParams(prev, {
						field: nextField === "all" ? null : nextField,
						entity: null,
					}),
				{ replace: true },
			);
		},
		[setSearchParams],
	);

	const fd = report.fieldsData;
	const partition = report.partitionReport;
	/* Superseded runs (owner @245) stay in the Runs rows but never in the
	   Fields grid: clusters/cells align to the ACTIVE rep universe. */
	const activeRuns = useMemo(
		() => report.runs.filter((r) => r.supersededBy === undefined),
		[report.runs],
	);
	const nameGate =
		report.matchingRules.gates.find((g) => g.field === "name") ??
		report.matchingRules.gates[0];
	const threshold = nameGate?.threshold ?? 1;

	/* R67: full planned grid; cells are looked up BY REP (never by array
	   index — persisted cells may skip reps without a result). */
	const planned = report.repeatsPlanned ?? activeRuns.length;
	const reps = useMemo(() => {
		const maxRep = activeRuns.reduce((a, r) => Math.max(a, r.rep), 0);
		return Array.from({ length: Math.max(planned, maxRep) }, (_, i) => i + 1);
	}, [planned, activeRuns]);
	const executedReps = useMemo(
		() => new Set(activeRuns.map((r) => r.rep)),
		[activeRuns],
	);
	const hasQueued = reps.some((rep) => !executedReps.has(rep));

	/* R44: fields come from the probe definition (gates), 1…N — not literals. */
	const fieldNames = useMemo(
		() => report.matchingRules.gates.map((g) => g.field),
		[report.matchingRules.gates],
	);
	const gateOf = useCallback(
		(f: string) =>
			report.matchingRules.gates.find((g) => g.field === f)?.threshold ?? 1,
		[report.matchingRules.gates],
	);
	const memberships = partition?.memberships ?? [];
	const doneRunIds = partition?.heatmap.runIds;
	const doneIndexByRunId = useMemo(
		() => buildDoneIndexByRunId(activeRuns, doneRunIds),
		[activeRuns, doneRunIds],
	);
	const membershipById = useMemo(
		() => new Map(memberships.map((m) => [m.entityId, m])),
		[memberships],
	);
	const membershipByName = useMemo(
		() =>
			new Map(
				memberships.map((m) => [String(m.fields?.name ?? m.entityId), m]),
			),
		[memberships],
	);

	/* R69: golden provenance + persisted per-cell golden gate results. */
	const goldenBound = report.golden.bound;
	const goldenItems = report.golden.items ?? [];
	const goldenLabel = report.golden.target
		? (report.golden.target.split("/").pop() ?? report.golden.target)
		: "golden set";
	const effMode = goldenBound ? mode : "between";
	const hasGoldenCells = useMemo(
		() =>
			fd.rawValues.some((r) =>
				r.cells.some((c) => c.golden && Object.keys(c.golden).length > 0),
			),
		[fd.rawValues],
	);
	const goldenCellMap = useMemo(() => {
		const m = new Map<string, Map<number, RawCell>>();
		for (const r of fd.rawValues)
			m.set(r.goldenId, new Map(r.cells.map((c) => [c.rep, c])));
		return m;
	}, [fd.rawValues]);
	/* R80 (owner @310): Between runs per-field Raw values = the derive-persisted
	   VALUE-CLUSTER universe — never the golden-keyed rawValues (those feed
	   Vs golden only). undefined = old payload → honest recompute hint. */
	const betweenValues = readBetweenValues(fd);
	const betweenRows = useMemo(
		() => buildBetweenRows({ betweenValues, field, search }),
		[betweenValues, field, search],
	);

	/* ---------- By item / Raw values: ONE row set for every field (R78).
	   The selector changes only the per-rep cell values (field-rows.ts). */
	const byItemRows = useMemo<FieldRow[]>(
		() =>
			buildByItemRows({
				byItem: fd.byItem,
				memberships,
				runs: activeRuns,
				doneRunIds,
				field,
				fieldNames,
				search,
				entityId: pinnedEntity,
			}),
		[
			fd.byItem,
			memberships,
			activeRuns,
			doneRunIds,
			field,
			fieldNames,
			search,
			pinnedEntity,
		],
	);

	const rawRows = useMemo<RawRow[]>(
		() =>
			buildRawRows({
				rawValues: fd.rawValues,
				memberships,
				runs: activeRuns,
				doneRunIds,
				field,
				search,
				entityId: pinnedEntity,
			}),
		[
			fd.rawValues,
			memberships,
			activeRuns,
			doneRunIds,
			field,
			search,
			pinnedEntity,
		],
	);

	if (report.schemaOlderThanSnapshot && fd.byItem.length === 0) {
		return (
			<StateBlock
				kind="no-data"
				title="Per-run fields not persisted"
				hint="The snapshot predates per-run field persistence (memberships/fields NULL). Recompute to fill the breakdown."
			/>
		);
	}

	/* Per-field rep value for the «all fields» golden view (memberships). */
	const valueForField = (r: RawRow, rep: number, f: string): string | null => {
		const cell = r.cells.find((c) => c.rep === rep);
		if (f === "name") return cell?.value ?? null;
		const m =
			membershipById.get(r.goldenId) ??
			membershipForRaw(r, memberships, activeRuns, doneRunIds) ??
			membershipByName.get(r.name);
		const run = activeRuns.find((x) => x.rep === rep);
		const clusterIdx = run ? doneIndexByRunId.get(run.runId) : undefined;
		if (!m || clusterIdx === undefined) return null;
		return f === "group"
			? (m.clusters[clusterIdx] ?? null)
			: m.clusters[clusterIdx] == null
				? null
				: String(m.fields?.[f] ?? "—");
	};

	/* ---------- By item columns ---------- */
	const byItemColumns: Column<FieldRow>[] = [
		{
			key: "name",
			label: "Entity",
			render: (r) => (
				<div className="min-w-36">
					<span className="text-xs font-medium text-accent">{r.name}</span>
					<div className="mt-0.5 flex items-center gap-1.5">
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 text-[10px]",
								TONE_BADGE_SOFT[r.state === "stable" ? "success" : "warning"],
							)}
						>
							{r.state}
						</Badge>
						<span className="text-[10px] text-muted-foreground tabular-nums">
							{r.present}/{activeRuns.length}
						</span>
					</div>
				</div>
			),
		},
		...reps.map((rep) => ({
			key: `rep-${rep}`,
			label: `Rep ${rep}`,
			render: (r: FieldRow): ReactNode | HeatCell => {
				const cell = r.cells.find((c) => c.rep === rep);
				if (!cell)
					return executedReps.has(rep) ? DASH : <QueuedCell rep={rep} />;
				if (cell.multi) {
					/* All fields at once: one labeled line per field (structured). */
					if (cell.multi.every((f) => f.value == null)) return DASH;
					return {
						content: (
							<span className="flex flex-col gap-0.5">
								{cell.multi.map((f) => (
									<span key={f.field} className="text-[11px] leading-snug">
										{/* R70: on the warning heat bg muted ink is 2.8:1 */}
										<span
											className={
												cell.differsFromMajority
													? "text-heat-cell-ink"
													: "text-muted-foreground"
											}
										>
											{f.field}:
										</span>{" "}
										{f.value == null ? (
											<span
												className={
													cell.differsFromMajority
														? "text-heat-cell-ink"
														: "text-muted-foreground"
												}
											>
												—
											</span>
										) : (
											f.value
										)}
									</span>
								))}
							</span>
						),
					};
				}
				if (cell.value == null) return DASH;
				return {
					content: (
						<span
							className={cn(
								"text-xs",
								cell.differsFromMajority && "font-semibold text-warning",
							)}
						>
							{cell.nearest && (
								<span
									className={cn(
										"mr-0.5",
										cell.differsFromMajority
											? "text-heat-cell-ink"
											: "text-muted-foreground",
									)}
									title="nearest candidate, not exact"
								>
									~
								</span>
							)}
							{cell.value}
						</span>
					),
					bg: cell.differsFromMajority
						? "color-mix(in srgb, var(--warning) 14%, var(--card))"
						: undefined,
				};
			},
		})),
	];

	/* R69/R79: provenance of the VS-GOLDEN first column — the values ARE the
	   golden set. Between runs never uses it (owner @304). */
	const provenanceLabel = (main: string) => (
		<span className="flex flex-col gap-0.5">
			<span>{main}</span>
			<Tip content={report.golden.target ?? "golden reference"}>
				<span className="block max-w-40 truncate text-[10px] font-normal text-muted-foreground">
					golden set: {goldenLabel}
				</span>
			</Tip>
		</span>
	);

	/* ---------- Raw values: Between runs = VALUE clusters (R80, owner @310).
	   Rows are values of the selected field over ALL reps (run-only included).
	   R82 (owner @351): NO leading column at all — the reps compare against
	   EACH OTHER, so the table is ONLY Rep 1…Rep N. The canonical cluster
	   value is not a column; it lives in the row tooltip/aria (rowTitle) and
	   in each cell tip. Heat = presence fraction (red→green, @338). */
	const betweenColumns: Column<BetweenRow>[] = [
		...reps.map((rep) => ({
			key: `rep-${rep}`,
			label: `Rep ${rep}`,
			render: (r: BetweenRow): ReactNode | HeatCell => {
				const cell = r.cells.find((c) => c.rep === rep);
				if (!cell)
					return executedReps.has(rep) ? DASH : <QueuedCell rep={rep} />;
				if (cell.value == null)
					return {
						content: (
							<span className="text-xs" title="absent in this rep">
								—
							</span>
						),
						bg: "var(--card)",
					};
				/* R82 (@351): canonical value lives in the tip, not a column. */
				const tip =
					cell.value === r.value
						? `${r.value} — present in ${r.present}/${r.runs} reps`
						: `${r.value} — surface form in this rep, present in ${r.present}/${r.runs} reps`;
				return {
					content: (
						<span className="flex flex-col gap-0.5" title={tip}>
							{/* @338: white heat-cell-ink on the red→green bg (≥4.5:1);
							    inherited --foreground was only 3.3:1 on the green end. */}
							<span className="text-xs text-heat-cell-ink">{cell.value}</span>
							{/* @295 convention: presence count under the value. */}
							<span className="font-mono text-[10px] text-heat-cell-ink tabular-nums">
								{r.present}/{r.runs}
							</span>
						</span>
					),
					/* @338: continuous red→green by presence fraction (was all-green). */
					bg: presenceHeatBg(r.fraction),
				};
			},
		})),
	];

	/* ---------- Raw values: Vs golden (R69) ---------- */
	const goldenColumns: Column<RawRow>[] = [
		{
			key: "golden",
			label: provenanceLabel("Golden value"),
			render: (r) => {
				const gi = goldenItems.find((i) => i.id === r.goldenId);
				if (!gi)
					return (
						<span
							className="text-xs text-muted-foreground"
							title="golden item values not persisted in this report"
						>
							—
						</span>
					);
				if (field === "all") {
					return (
						<span className="flex flex-col gap-0.5">
							{fieldNames.map((f) => {
								const v = (gi as unknown as Record<string, unknown>)[f];
								return (
									<span key={f} className="text-[11px] leading-snug">
										<span className="text-muted-foreground">{f}:</span>{" "}
										{v == null ? (
											<span className="text-muted-foreground">—</span>
										) : (
											String(v)
										)}
									</span>
								);
							})}
						</span>
					);
				}
				const v = (gi as unknown as Record<string, unknown>)[field];
				return (
					<span className="text-xs font-medium">
						{v == null ? DASH : String(v)}
					</span>
				);
			},
		},
		...reps.map((rep) => ({
			key: `rep-${rep}`,
			label: `Rep ${rep}`,
			render: (r: RawRow): ReactNode | HeatCell => {
				const cell = r.cells.find((c) => c.rep === rep);
				if (!cell)
					return executedReps.has(rep) ? DASH : <QueuedCell rep={rep} />;
				const golden = goldenCellMap.get(r.goldenId)?.get(rep)?.golden;
				const hasGolden = !!golden && Object.keys(golden).length > 0;
				/* R80 (owner @318): ALWAYS show what the model returned — the
				   matched value, or the nearest candidate surface when the gate
				   failed. Only a rep with no candidate at all is honestly absent. */
				const display = goldenDisplayValue(cell);
				const candidate = candidateOf(cell);
				if (display == null && !hasGolden)
					return { content: DASH, bg: "var(--card)" };
				if (!hasGolden)
					return {
						content: (
							<span
								className="text-xs"
								title="golden comparison not persisted for this cell — recompute"
							>
								{display ?? "—"}
							</span>
						),
						bg: "var(--card)",
					};
				if (field === "all") {
					const entries = fieldNames
						.filter((f) => golden[f])
						.map((f) => ({ f, g: golden[f] }));
					if (entries.length === 0)
						return {
							content: <span className="text-xs">{display ?? "—"}</span>,
						};
					const allPassed = entries.every((e) => e.g.passed);
					return {
						content: (
							<span className="flex flex-col gap-0.5">
								{entries.map(({ f, g }) => (
									<span
										key={f}
										className="flex flex-wrap items-center gap-1 text-[11px] leading-snug"
										title={`${f}: score ${g.score == null ? "n/a" : fmtScore(g.score)} vs gate ${gateOf(f)} — ${g.passed ? "passed" : "failed"}`}
									>
										<span className="text-heat-cell-ink">{f}:</span>
										{/* @318: the model's per-field value even on fail;
										    membership fallback for old payloads. */}
										<span>
											{candidate?.fields[f] ?? valueForField(r, rep, f) ?? "—"}
										</span>
										<Badge
											variant="outline"
											className={cn(
												"h-4 px-1 text-[10px]",
												TONE_BADGE_SOFT[g.passed ? "success" : "error"],
											)}
										>
											{g.passed ? "pass" : "fail"}
										</Badge>
									</span>
								))}
							</span>
						),
						bg: allPassed
							? "color-mix(in srgb, var(--success) 28%, var(--card))"
							: "color-mix(in srgb, var(--error) 16%, var(--card))",
					};
				}
				const g = golden[field];
				if (!g)
					return {
						content: (
							<span
								className="text-xs"
								title={`${field}: golden comparison not persisted for this cell — recompute`}
							>
								{display ?? "—"}
							</span>
						),
						bg: "var(--card)",
					};
				const gate = gateOf(field);
				const absent = cell.value == null;
				return {
					content: (
						<span
							className="flex flex-col gap-0.5"
							title={`${absent ? (display != null ? "absent — nearest candidate shown. " : "absent. ") : ""}${field}: score ${g.score == null ? "n/a" : fmtScore(g.score)} vs gate ${gate} — ${g.passed ? "passed" : "failed"}`}
						>
							<span className="text-xs">{display ?? "—"}</span>
							{g.score != null && (
								<span className="font-mono text-[10px] text-heat-cell-ink tabular-nums">
									{fmtScore(g.score)} / ≥{gate}
								</span>
							)}
						</span>
					),
					bg: g.passed
						? `color-mix(in srgb, var(--success) ${Math.round((g.score ?? 1) * 55)}%, var(--card))`
						: "color-mix(in srgb, var(--error) 16%, var(--card))",
				};
			},
		})),
	];

	const runOnlyRows = fd.runOnlyValues.map((r) => ({
		value: r.value,
		nearest: r.nearestReference ?? null,
		score: r.score ?? null,
	}));
	const needsMemberships = field !== "name" && field !== "all";
	/* R80: Between-runs per-field rows come from betweenValues (not
	   memberships); «All» reuses the byItem entity rows. Memberships gate
	   only byItem and the Vs-golden derived fields. */
	const noFieldData =
		(view === "byItem" || effMode === "golden") &&
		needsMemberships &&
		memberships.length === 0;
	const constantCards = fd.constantFields.filter(
		(cf) => field === "all" || cf.field === field,
	);
	/* R78 (owner @267): selecting a field ALWAYS shows its per-rep values —
	   the constant-field card is supplementary, never a replacement table. */
	const showRawTable = view === "raw";
	const goldenNoData =
		view === "raw" && effMode === "golden" && !hasGoldenCells;
	/* R80 (owner @318): Between runs «All» = entity-aligned matcher clusters
	   with multi-field cells — objects to compare. A single field = the
	   value-cluster universe; an old payload without betweenValues → honest
	   recompute hint (never the golden-keyed rows, never invented values). */
	const rawSource = betweenRawSource({
		view,
		mode: effMode,
		field,
		hasBetweenValues: betweenValues !== undefined,
	});
	const betweenAll = showRawTable && rawSource === "byItem";
	const betweenNoData = showRawTable && rawSource === "no-data";
	const activeRows: (FieldRow | RawRow | BetweenRow)[] =
		view === "byItem" || betweenAll
			? byItemRows
			: effMode === "golden"
				? goldenNoData
					? []
					: rawRows
				: (betweenRows ?? []);
	const activeColumns =
		view === "byItem" || betweenAll
			? byItemColumns
			: effMode === "golden"
				? goldenColumns
				: betweenColumns;
	/* Index-qualified keys keep EVERY row even when a snapshot repeats an
	   entityId (owner: never drop data; avoids stale-cell reconciliation). */
	const rowKey = (r: FieldRow | RawRow | BetweenRow, i: number) =>
		`${"goldenId" in r ? r.goldenId : "entityId" in r ? r.entityId : r.value}#${i}`;

	/* R83 (@357): toolbar audit — every control stays visible in every mode;
	   inapplicable ones are disabled WITH a reason, never silently hidden. */
	const searchesValues = view === "raw" && effMode === "between" && !betweenAll;
	const usesByItemCols = view === "byItem" || betweenAll;
	const modeDisabledTip =
		"Comparison mode applies to Raw values — By item always compares the same entities across runs.";
	const noGoldenTip =
		"No golden reference bound. Bind a golden set to compare against it.";
	/* Legend follows the table: shown whenever a heat grid actually renders. */
	const showTable =
		!betweenNoData &&
		!goldenNoData &&
		!noFieldData &&
		!(view === "byItem" && fd.byItem.length === 0 && !partition) &&
		activeRows.length > 0;
	/* R83 (@363): one legend per heat view, rendered INLINE in the toolbar
	   (not a separate row) so the control block stays compact. */
	const legendItems = !showTable
		? null
		: usesByItemCols
			? [
					{
						color: "color-mix(in srgb, var(--warning) 14%, var(--card))",
						label: "differs from majority",
					},
					{ color: "var(--card)", label: "matches majority" },
					...(hasQueued ? [QUEUED_LEGEND_ITEM] : []),
				]
			: view === "raw" && effMode === "between" && !betweenAll
				? [
						{ color: "var(--card)", label: "absent" },
						{
							color: presenceHeatGradient(),
							label: "minority → all reps",
							wide: true,
						},
						...(hasQueued ? [QUEUED_LEGEND_ITEM] : []),
					]
				: view === "raw" && effMode === "golden"
					? [
							{
								color: "color-mix(in srgb, var(--success) 55%, var(--card))",
								label: "passed the golden gate",
							},
							{
								color: "color-mix(in srgb, var(--error) 16%, var(--card))",
								label: "failed the golden gate",
							},
							{ color: "var(--card)", label: "absent / not persisted" },
							...(hasQueued ? [QUEUED_LEGEND_ITEM] : []),
						]
					: null;

	return (
		<div className="space-y-[var(--sp-4)]">
			{/* R83 (@366): STABLE zones — control positions never depend on the
			    number of fields/reps. Row 1: search + view + mode at fixed spots.
			    Row 2: field chips ALONE (wrap/scroll stays inside this zone, moves
			    nothing else). Legend: its own stable slot, never sharing the chips
			    row. Minimal gaps between zones; @357 honest disabled, not hidden. */}
			<div className="space-y-2">
				{/* @372: search LEFT, view/mode controls RIGHT (ml-auto group);
				    a clear gap separates the Field selector from the legend. */}
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
					<SearchInput
						value={search}
						onChange={handleSearchChange}
						placeholder="Search…"
						ariaLabel={searchesValues ? "Search values" : "Search entities"}
					/>
					<div className="ml-auto flex flex-wrap items-center gap-x-2 gap-y-1.5">
						<Segmented
							items={[
								{ id: "byItem", label: `By item ${fd.byItem.length}` },
								{ id: "raw", label: "Raw values" },
							]}
							value={view}
							onChange={handleViewChange}
							ariaLabel="Fields view"
						/>
						<Segmented
							items={[
								{ id: "between", label: "Between runs" },
								{
									id: "golden",
									label: "Vs golden",
									disabled: !goldenBound,
									tip: !goldenBound ? noGoldenTip : undefined,
								},
							]}
							value={view === "byItem" ? "between" : effMode}
							onChange={(m) => handleModeChange(m as "between" | "golden")}
							ariaLabel="Comparison mode"
							disabled={view === "byItem"}
							tip={view === "byItem" ? modeDisabledTip : undefined}
						/>
						{view === "raw" && !goldenBound && (
							<span className="text-[11px] text-muted-foreground">
								No golden reference bound.
							</span>
						)}
					</div>
				</div>

				{/* R44/R78: field selector — data-first; selects WHICH field the
				    cells show, never filters rows. @357: re-click keeps it. */}
				{fieldNames.length > 0 && (
					<FilterChips
						groups={[
							{
								id: "field",
								label: "Field",
								single: true,
								items: [
									{ id: "all", label: `All (${fieldNames.length})` },
									...fieldNames.map((f) => ({ id: f, label: f })),
								],
							},
						]}
						value={{ field: [field] }}
						onChange={(next) => {
							const f = next.field?.[0];
							if (f) handleFieldChange(f);
						}}
					/>
				)}

				{legendItems && (
					<div className="pt-2">
						<LegendRow items={legendItems} />
					</div>
				)}
			</div>

			{view === "raw" && effMode === "between" && constantCards.length > 0 && (
				<div className="space-y-2">
					{constantCards.map((cf) => (
						<Card key={cf.field} className="gap-1">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-mono text-xs font-semibold">
									{cf.field}
								</span>
								<Badge
									variant="outline"
									className={cn(
										"h-5 px-2 text-[11px]",
										TONE_BADGE_SOFT.success,
									)}
								>
									constant
								</Badge>
							</div>
							<div className="space-y-0.5">
								<KeyValue>
									{cf.values.length} values: {cf.values.join(", ")}
								</KeyValue>
								<KeyValue className="block">
									{fmtPct(cf.agreement, 0)} agreement across runs
								</KeyValue>
								<KeyValue className="block">
									{betweenAll ? byItemRows.length : (betweenRows?.length ?? 0)}{" "}
									rows in the table below
								</KeyValue>
							</div>
						</Card>
					))}
				</div>
			)}

			{betweenNoData ? (
				<StateBlock
					kind="no-data"
					title="Between-runs value universe not persisted"
					hint="This report predates the value-cluster derive (fieldsData.betweenValues). Recompute to fill the between-runs comparison — no numbers are invented here."
				/>
			) : goldenNoData ? (
				<StateBlock
					kind="no-data"
					title="Per-run golden comparison not persisted"
					hint="This report has no per-cell golden scores (cells.golden). Recompute to fill the comparison — no numbers are invented here."
				/>
			) : noFieldData ? (
				<StateBlock
					kind="no-data"
					title={`Per-run ${field} values not persisted`}
					hint="The snapshot has no memberships for this field. Recompute to fill the breakdown."
				/>
			) : view === "byItem" && fd.byItem.length === 0 && !partition ? (
				<StateBlock
					kind="no-data"
					title="No per-entity breakdown"
					hint="This probe declares no group partition, so there is no per-entity membership grid. Between-run stability is shown in Runs and Issues."
				/>
			) : activeRows.length > 0 ? (
				/* R68: INLINE full access (RunOnlyTable pattern) — showing N of M
				   + Show all (M)/Collapse; the table grows in place, no drawer. */
				<DataTable
					columns={activeColumns as Column<FieldRow | RawRow | BetweenRow>[]}
					rows={expanded ? activeRows : activeRows.slice(0, PREVIEW_N)}
					rowKey={rowKey}
					/* R82 (@351): the rep-only Between-runs table has no anchor
					   column, so nothing is sticky; other views keep theirs. */
					stickyFirst={
						!(view === "raw" && effMode === "between" && !betweenAll)
					}
					/* R82 (@351): canonical cluster value → row tooltip/aria. */
					rowTitle={
						view === "raw" && effMode === "between" && !betweenAll
							? (r) =>
									"value" in r
										? `${r.value} — present in ${r.present}/${r.runs} reps`
										: undefined
							: undefined
					}
					size="sm"
					onRowClick={
						view === "raw" && effMode === "between" && !betweenAll
							? undefined /* value clusters are not entities — no drawer */
							: (r) =>
									setEntityId(
										"goldenId" in r
											? r.name
											: "entityId" in r
												? r.entityId
												: null,
									)
					}
					total={activeRows.length}
					footer={
						activeRows.length > PREVIEW_N ? (
							<Button
								size="xs"
								variant="outline"
								onClick={() => setExpanded((e) => !e)}
							>
								{expanded ? "Collapse" : `Show all (${activeRows.length})`}
							</Button>
						) : undefined
					}
				/>
			) : (
				<StateBlock kind="no-results" />
			)}

			{view === "raw" &&
				effMode === "golden" &&
				report.goldenRepeatability != null &&
				(field === "all" || field === "name") && (
					<RunOnlyTable
						rows={runOnlyRows}
						threshold={threshold}
						title="Run-only values"
						subtitle="values present in runs but absent from the reference"
					/>
				)}

			<EntityDrawer
				entityId={entityId}
				partition={partition}
				runs={report.runs}
				open={entityId != null}
				onOpenChange={(o) => !o && setEntityId(null)}
				onOpenRawValues={() => {
					setEntityId(null);
					handleViewChange("raw");
				}}
			/>
		</div>
	);
}
