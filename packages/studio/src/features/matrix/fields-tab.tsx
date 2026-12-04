import {
	Card,
	type Column,
	DataTable,
	FilterChips,
	type HeatCell,
	KeyValue,
	LegendRow,
	MediaValue,
	SearchInput,
	Section,
	Segmented,
	StateBlock,
	StatusBadge,
	StructuredValueCell,
	TONE_BADGE_SOFT,
	Tip,
	isStructuredFieldValue,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { QUEUED_LEGEND_ITEM, QUEUED_META } from "@/components/viz";
import {
	RunOnlyTable,
	formatGoldenFieldValue,
} from "@/features/shared/golden-tables";
import { EntityDrawer } from "@/features/shared/item-drawer";
import { fmtPct, fmtScore } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ContentDescriptor, StabilityReport } from "@aqven/shared";
/**
 * Matrix Fields tab (§1.5, R11/R12/R16/R35/R44/R78/R80):
 * - Data-first field selector (All + 1…N declared gates, zero hardcoded names).
 * - Reads per-cell `fields` / `candidate.fields` and `gi.fields[f]` directly,
 *   falling back to `partition.clusterBy` + `memberships` only on legacy
 *   snapshots without per-cell field maps.
 * - Renders `<MediaValue>` when `gate.content` / `itemContent` / `fieldContent`
 *   is declared, and surfaces `Intra-run duplicate splits` when present.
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

function IntraRunSplitsSection({
	splits,
	runs,
}: {
	splits: NonNullable<StabilityReport["intraRunSplits"]>;
	runs: StabilityReport["runs"];
}) {
	const [expanded, setExpanded] = useState(false);
	if (splits.length === 0) return null;
	const repByRunId = new Map(runs.map((r) => [r.runId, r.rep]));
	type SplitRow = (typeof splits)[number];
	const shown = expanded ? splits : splits.slice(0, PREVIEW_N);
	const columns: Column<SplitRow>[] = [
		{
			key: "entity",
			label: "Entity",
			render: (s) => (
				<div>
					<span className="text-xs font-medium text-accent">{s.text}</span>
					{s.entityId !== s.text && (
						<div className="font-mono text-[10px] text-muted-foreground">
							{s.entityId}
						</div>
					)}
				</div>
			),
		},
		{
			key: "runs",
			label: "Runs with duplicates",
			num: true,
			render: (s) => (
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-2 font-mono text-[11px] tabular-nums",
						TONE_BADGE_SOFT.warning,
					)}
				>
					{s.runsWithDuplicates}/{s.totalRuns}
				</Badge>
			),
		},
		{
			key: "examples",
			label: "Duplicate surface forms within a single run",
			render: (s) => (
				<div className="space-y-0.5 text-xs">
					{s.examples.map((ex) => {
						const rep = repByRunId.get(ex.runId);
						return (
							<div
								key={ex.runId}
								className="flex flex-wrap items-center gap-1.5"
							>
								<span className="font-mono text-[10px] text-muted-foreground">
									{rep != null ? `Rep ${rep}` : ex.runId.slice(0, 8)}:
								</span>
								<span>{ex.values.join(" · ")}</span>
							</div>
						);
					})}
				</div>
			),
		},
	];

	return (
		<Section
			title={
				<>
					Intra-run duplicate splits{" "}
					<Badge
						variant="outline"
						className="ml-1 h-5 px-2 text-[11px] tabular-nums"
					>
						{splits.length}
					</Badge>
				</>
			}
			subtitle="Aligned entities where a single run produced ≥2 items mapped to the same cluster"
			actions={
				splits.length > PREVIEW_N ? (
					<Button
						size="xs"
						variant="outline"
						onClick={() => setExpanded((e) => !e)}
					>
						{expanded ? "Collapse" : `Show all (${splits.length})`}
					</Button>
				) : undefined
			}
		>
			<DataTable
				columns={columns}
				rows={shown}
				rowKey={(s, idx) => `${s.entityId}#${idx}`}
				size="sm"
				total={splits.length}
			/>
		</Section>
	);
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
	const partitionSpec = report.matchingRules.partition;
	const gates = report.matchingRules.gates;
	const activeRuns = useMemo(
		() => report.runs.filter((r) => r.supersededBy === undefined),
		[report.runs],
	);
	const threshold =
		gates.find((g) => g.type === "embedding" || g.type === "features")
			?.threshold ??
		gates[0]?.threshold ??
		1;
	const identityGateField = useMemo(
		() =>
			gates.find((g) => g.field === report.matchingRules.identity)?.field ??
			gates[0]?.field,
		[gates, report.matchingRules.identity],
	);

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

	const fieldNames = useMemo(() => gates.map((g) => g.field), [gates]);
	const gateOf = useCallback(
		(f: string) => gates.find((g) => g.field === f)?.threshold ?? 1,
		[gates],
	);
	const contentForField = useCallback(
		(f: string): ContentDescriptor | undefined =>
			gates.find((g) => g.field === f)?.content ??
			report.matchingRules.itemContent?.[f] ??
			report.golden.fieldContent?.[f],
		[gates, report.matchingRules.itemContent, report.golden.fieldContent],
	);
	const baseRef = report.golden.target;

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
	const hasByItemCellFields = useMemo(
		() => fd.byItem.some((r) => r.cells.some((c) => c.fields !== undefined)),
		[fd.byItem],
	);
	const hasRawCandidateFields = useMemo(
		() =>
			fd.rawValues.some((r) =>
				r.cells.some((c) => c.candidate?.fields !== undefined),
			),
		[fd.rawValues],
	);
	const goldenCellMap = useMemo(() => {
		const m = new Map<string, Map<number, RawCell>>();
		for (const r of fd.rawValues)
			m.set(r.goldenId, new Map(r.cells.map((c) => [c.rep, c])));
		return m;
	}, [fd.rawValues]);
	const byItemCellMap = useMemo(() => {
		const m = new Map<
			string,
			Map<
				number,
				StabilityReport["fieldsData"]["byItem"][number]["cells"][number]
			>
		>();
		for (const r of fd.byItem) {
			m.set(r.entityId, new Map(r.cells.map((c) => [c.rep, c])));
		}
		return m;
	}, [fd.byItem]);

	const betweenValues = readBetweenValues(fd);
	const betweenRows = useMemo(
		() => buildBetweenRows({ betweenValues, field, search }),
		[betweenValues, field, search],
	);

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
				partition: partitionSpec,
				identityField: identityGateField,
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
			partitionSpec,
			identityGateField,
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
				fieldNames,
				search,
				entityId: pinnedEntity,
				partition: partitionSpec,
				identityField: identityGateField,
			}),
		[
			fd.rawValues,
			memberships,
			activeRuns,
			doneRunIds,
			field,
			fieldNames,
			search,
			pinnedEntity,
			partitionSpec,
			identityGateField,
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

	const renderFieldValue = (f: string, val: unknown): ReactNode => {
		if (val == null || val === "") return null;
		const desc = contentForField(f);
		if (desc) {
			return (
				<MediaValue
					value={val}
					descriptor={desc}
					variant="cell"
					baseRef={baseRef}
				/>
			);
		}
		if (isStructuredFieldValue(val)) {
			return <StructuredValueCell value={val} />;
		}
		return formatGoldenFieldValue(val);
	};

	/* Per-field rep value for Vs-golden `all` view: reads persisted cell/candidate
	   fields first, falling back to partition memberships only on legacy snapshots. */
	const valueForField = (r: RawRow, rep: number, f: string): string | null => {
		const rawCell = goldenCellMap.get(r.goldenId)?.get(rep);
		if (rawCell?.candidate?.fields && f in rawCell.candidate.fields) {
			return rawCell.candidate.fields[f] ?? null;
		}
		const byCell = byItemCellMap.get(r.goldenId)?.get(rep);
		if (byCell?.fields && f in byCell.fields) {
			return byCell.fields[f] ?? null;
		}
		const cell = r.cells.find((c) => c.rep === rep);
		if (f === identityGateField && cell?.value != null) return cell.value;
		if (memberships.length === 0) return null;
		const m =
			membershipById.get(r.goldenId) ??
			membershipForRaw(r, memberships, activeRuns, doneRunIds);
		const run = activeRuns.find((x) => x.rep === rep);
		const clusterIdx = run ? doneIndexByRunId.get(run.runId) : undefined;
		if (!m || clusterIdx === undefined) return null;
		const clusterBy = partitionSpec?.clusterBy;
		if (clusterBy && f === clusterBy) {
			return m.clusters[clusterIdx] ?? null;
		}
		return m.clusters[clusterIdx] == null
			? null
			: (formatGoldenFieldValue(m.fields?.[f]) ?? "—");
	};

	const byItemColumns: Column<FieldRow>[] = [
		{
			key: "entity",
			label: "Entity",
			render: (r) => {
				const idDesc = identityGateField
					? contentForField(identityGateField)
					: undefined;
				return (
					<div className="min-w-36">
						{idDesc ? (
							<MediaValue
								value={r.name}
								descriptor={idDesc}
								variant="cell"
								baseRef={baseRef}
							/>
						) : (
							<span className="text-xs font-medium text-accent">{r.name}</span>
						)}
						<div className="mt-0.5 flex items-center gap-1.5">
							<StatusBadge
								domain="itemStability"
								value={String(r.state)}
								size="xs"
								soft
							/>
							<span className="text-[10px] text-muted-foreground tabular-nums">
								{r.present}/{activeRuns.length}
							</span>
						</div>
					</div>
				);
			},
		},
		...reps.map((rep) => ({
			key: `rep-${rep}`,
			label: `Rep ${rep}`,
			render: (r: FieldRow): ReactNode | HeatCell => {
				const cell = r.cells.find((c) => c.rep === rep);
				if (!cell)
					return executedReps.has(rep) ? DASH : <QueuedCell rep={rep} />;
				if (cell.multi) {
					if (cell.multi.every((f) => f.value == null)) return DASH;
					return {
						content: (
							<span className="flex flex-col gap-0.5">
								{cell.multi.map((f) => {
									const rendered = renderFieldValue(f.field, f.value);
									return (
										<span key={f.field} className="text-[11px] leading-snug">
											<span
												className={
													cell.differsFromMajority
														? "text-heat-cell-ink"
														: "text-muted-foreground"
												}
											>
												{f.field}:
											</span>{" "}
											{rendered == null ? (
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
												rendered
											)}
										</span>
									);
								})}
							</span>
						),
						bg: cell.differsFromMajority
							? "color-mix(in srgb, var(--warning) 14%, var(--card))"
							: undefined,
					};
				}
				if (cell.value == null) return DASH;
				const rendered = renderFieldValue(field, cell.value);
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
							{rendered ?? cell.value}
						</span>
					),
					bg: cell.differsFromMajority
						? "color-mix(in srgb, var(--warning) 14%, var(--card))"
						: undefined,
				};
			},
		})),
	];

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
				const tip =
					cell.value === r.value
						? `${r.value} — present in ${r.present}/${r.runs} reps`
						: `${r.value} — surface form in this rep, present in ${r.present}/${r.runs} reps`;
				const desc = contentForField(field);
				return {
					content: (
						<span className="flex flex-col gap-0.5" title={tip}>
							<span className="text-xs text-heat-cell-ink">
								{desc ? (
									<MediaValue
										value={cell.value}
										descriptor={desc}
										variant="cell"
										baseRef={baseRef}
									/>
								) : (
									cell.value
								)}
							</span>
							<span className="font-mono text-[10px] text-heat-cell-ink tabular-nums">
								{r.present}/{r.runs}
							</span>
						</span>
					),
					bg: presenceHeatBg(r.fraction),
				};
			},
		})),
	];

	const readGoldenItemField = (
		gi: NonNullable<StabilityReport["golden"]["items"]>[number],
		f: string,
	): unknown => {
		if (gi.fields && f in gi.fields) return gi.fields[f];
		return (gi as unknown as Record<string, unknown>)[f];
	};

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
								const v = readGoldenItemField(gi, f);
								const rendered = renderFieldValue(f, v);
								return (
									<span key={f} className="text-[11px] leading-snug">
										<span className="text-muted-foreground">{f}:</span>{" "}
										{rendered == null ? (
											<span className="text-muted-foreground">—</span>
										) : (
											rendered
										)}
									</span>
								);
							})}
						</span>
					);
				}
				const v = readGoldenItemField(gi, field);
				const rendered = renderFieldValue(field, v);
				return <span className="text-xs font-medium">{rendered ?? DASH}</span>;
			},
		},
		...reps.map((rep) => ({
			key: `rep-${rep}`,
			label: `Rep ${rep}`,
			render: (r: RawRow): ReactNode | HeatCell => {
				const cell = r.cells.find((c) => c.rep === rep);
				if (!cell)
					return executedReps.has(rep) ? DASH : <QueuedCell rep={rep} />;
				const rawCell = goldenCellMap.get(r.goldenId)?.get(rep);
				const golden = rawCell?.golden;
				const hasGolden = !!golden && Object.keys(golden).length > 0;
				const candidate = candidateOf(rawCell ?? cell);
				const singleFieldVal =
					field === "all"
						? goldenDisplayValue(rawCell ?? cell)
						: (cell.value ??
							(candidate?.fields && field in candidate.fields
								? candidate.fields[field]
								: goldenDisplayValue(cell)));
				if (singleFieldVal == null && !hasGolden)
					return { content: DASH, bg: "var(--card)" };
				if (!hasGolden)
					return {
						content: (
							<span
								className="text-xs"
								title="golden comparison not persisted for this cell — recompute"
							>
								{field === "all"
									? (singleFieldVal ?? "—")
									: (renderFieldValue(field, singleFieldVal) ?? "—")}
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
							content: <span className="text-xs">{singleFieldVal ?? "—"}</span>,
						};
					const allPassed = entries.every((e) => e.g?.passed);
					return {
						content: (
							<span className="flex flex-col gap-0.5">
								{entries.map(({ f, g }) => {
									if (!g) return null;
									const fv =
										candidate?.fields && f in candidate.fields
											? candidate.fields[f]
											: valueForField(r, rep, f);
									const rendered = renderFieldValue(f, fv);
									return (
										<span
											key={f}
											className="flex flex-wrap items-center gap-1 text-[11px] leading-snug"
											title={`${f}: score ${g.score == null ? "n/a" : fmtScore(g.score)} vs gate ${gateOf(f)} — ${g.passed ? "passed" : "failed"}`}
										>
											<span className="text-heat-cell-ink">{f}:</span>
											<span>{rendered ?? "—"}</span>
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
									);
								})}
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
								{renderFieldValue(field, singleFieldVal) ?? "—"}
							</span>
						),
						bg: "var(--card)",
					};
				const gate = gateOf(field);
				const absent = cell.value == null;
				const rendered = renderFieldValue(field, singleFieldVal);
				return {
					content: (
						<span
							className="flex flex-col gap-0.5"
							title={`${absent ? (singleFieldVal != null ? "absent — nearest candidate shown. " : "absent. ") : ""}${field}: score ${g.score == null ? "n/a" : fmtScore(g.score)} vs gate ${gate} — ${g.passed ? "passed" : "failed"}`}
						>
							<span className="text-xs">{rendered ?? "—"}</span>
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
	const needsExtraFieldPersistence =
		field !== "all" && field !== identityGateField;
	const noFieldData =
		needsExtraFieldPersistence &&
		memberships.length === 0 &&
		(view === "byItem"
			? !hasByItemCellFields && fd.byItem.length > 0
			: effMode === "golden"
				? !hasRawCandidateFields && !hasGoldenCells
				: false);
	const constantCards = fd.constantFields.filter(
		(cf) => field === "all" || cf.field === field,
	);
	const showRawTable = view === "raw";
	const goldenNoData =
		view === "raw" && effMode === "golden" && !hasGoldenCells;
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
	const rowKey = (r: FieldRow | RawRow | BetweenRow, i: number) =>
		`${"goldenId" in r ? r.goldenId : "entityId" in r ? r.entityId : r.value}#${i}`;

	const searchesValues = view === "raw" && effMode === "between" && !betweenAll;
	const usesByItemCols = view === "byItem" || betweenAll;
	const modeDisabledTip =
		"Comparison mode applies to Raw values — By item always compares the same entities across runs.";
	const noGoldenTip =
		"No golden reference bound. Bind a golden set to compare against it.";
	const showTable =
		!betweenNoData &&
		!goldenNoData &&
		!noFieldData &&
		!(view === "byItem" && fd.byItem.length === 0 && !partition) &&
		activeRows.length > 0;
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

	const resolveRowEntityId = (
		r: FieldRow | RawRow | BetweenRow,
	): string | null => {
		if ("goldenId" in r) {
			if (partition?.entities.some((e) => e.entityId === r.goldenId)) {
				return r.goldenId;
			}
			const matchedMembership =
				memberships.length > 0
					? membershipForRaw(r, memberships, activeRuns, doneRunIds)
					: undefined;
			return matchedMembership?.entityId ?? r.goldenId;
		}
		if ("entityId" in r) return r.entityId;
		return null;
	};

	return (
		<div className="space-y-[var(--sp-4)]">
			<div className="space-y-2">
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
					hint="The snapshot has no persisted per-cell values or memberships for this field. Recompute to fill the breakdown."
				/>
			) : view === "byItem" && fd.byItem.length === 0 && !partition ? (
				<StateBlock
					kind="no-data"
					title="No per-entity breakdown"
					hint="This snapshot has no aligned entities yet. Between-run stability is shown in Runs and Issues."
				/>
			) : activeRows.length > 0 ? (
				<DataTable
					columns={activeColumns as Column<FieldRow | RawRow | BetweenRow>[]}
					rows={expanded ? activeRows : activeRows.slice(0, PREVIEW_N)}
					rowKey={rowKey}
					stickyFirst={
						!(view === "raw" && effMode === "between" && !betweenAll)
					}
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
							? undefined
							: (r) => setEntityId(resolveRowEntityId(r))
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

			{report.intraRunSplits && report.intraRunSplits.length > 0 && (
				<IntraRunSplitsSection
					splits={report.intraRunSplits}
					runs={activeRuns}
				/>
			)}

			{view === "raw" &&
				effMode === "golden" &&
				report.goldenRepeatability != null &&
				(field === "all" || field === identityGateField) && (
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
				report={report}
				gates={gates}
				itemContent={report.matchingRules.itemContent}
				baseRef={baseRef}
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
