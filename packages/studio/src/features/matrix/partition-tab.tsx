import {
	type Column,
	DataTable,
	Drawer,
	KeyValue,
	LegendRow,
	Section,
	StateBlock,
	StatusBadge,
	TONE_BADGE_SOFT,
	formatFieldValueText,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	AriHeatmap,
	PRESENCE_SQUARES_LEGEND,
	REP_SQUARES_LEGEND,
	type RepSquare,
	RepSquares,
	RunChip,
} from "@/components/viz";
import { EntityDrawer } from "@/features/shared/item-drawer";
import { fmtPct, fmtScore } from "@/lib/format";
import { runInProgress } from "@/lib/live";
import { ariWord } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type {
	PartitionReport,
	PresenceState,
	StabilityReport,
} from "@aqven/shared";
/**
 * Matrix Partition tab (§1.5, R8/R21): status + kv summary, moved entities
 * (Group by run — group name ABOVE, RepSquares below), missing (Absent in),
 * worst pairs top-5 + F1 + «All pairs», AriHeatmap (cell → PairDrawer),
 * diagnostics (crisp resolutions / run shapes drawers). measurement_error →
 * honest errors table WITHOUT ARI; not_applicable → reason; no-data marker.
 */
import { useMemo, useState } from "react";

type Membership = PartitionReport["memberships"][number];
type Pair = PartitionReport["pairs"][number];

function majorityOf(clusters: (string | null)[]): string | null {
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

const PAIR_DIFF_PREVIEW_N = 40;

function PairDrawer({
	pair,
	report,
	open,
	onOpenChange,
}: {
	pair: Pair | null;
	report: StabilityReport;
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	const [showAll, setShowAll] = useState(false);
	const partition = report.partitionReport;
	const runById = useMemo(
		() => new Map(report.runs.map((r) => [r.runId, r])),
		[report.runs],
	);
	const repOf = (id: string) => runById.get(id)?.rep ?? "?";
	const ai =
		pair && partition ? partition.heatmap.runIds.indexOf(pair.aRunId) : -1;
	const bi =
		pair && partition ? partition.heatmap.runIds.indexOf(pair.bRunId) : -1;
	const differing = useMemo(() => {
		if (!pair || !partition || ai < 0 || bi < 0) return [];
		return partition.memberships.filter(
			(m) => (m.clusters[ai] ?? null) !== (m.clusters[bi] ?? null),
		);
	}, [pair, partition, ai, bi]);
	const visibleDiffering = showAll
		? differing
		: differing.slice(0, PAIR_DIFF_PREVIEW_N);
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={
				pair ? `Rep ${repOf(pair.aRunId)} × Rep ${repOf(pair.bRunId)}` : "Pair"
			}
			description="Pairwise grouping agreement"
		>
			{pair && (
				<>
					<div className="grid grid-cols-3 gap-3 text-xs">
						<KeyValue>
							ARI{" "}
							<b className="text-foreground tabular-nums">
								{pair.degenerate ? "—" : fmtScore(pair.ari)}
							</b>
						</KeyValue>
						<KeyValue>
							F1{" "}
							<b className="text-foreground tabular-nums">
								{pair.degenerate ? "—" : fmtScore(pair.f1)}
							</b>
						</KeyValue>
						<KeyValue>
							intersection{" "}
							<b className="text-foreground tabular-nums">
								{pair.intersectionSize}
							</b>
						</KeyValue>
					</div>
					{pair.degenerate && (
						<StateBlock
							kind="no-data"
							title="Degenerate pair"
							hint="One side collapsed to a single cluster — ARI would be meaningless, shown as «—»."
						/>
					)}
					{differing.length > 0 && (
						<div>
							<div className="mb-1.5 text-xs font-medium">
								Entities in different groups ({differing.length})
							</div>
							<DataTable
								columns={[
									{
										key: "entityId",
										label: "Entity",
										render: (m: Membership) => (
											<span className="text-xs font-medium">{m.entityId}</span>
										),
									},
									{
										key: "a",
										label: `Rep ${repOf(pair.aRunId)}`,
										render: (m: Membership) => (
											<span className="text-xs">
												{m.clusters[ai] ?? "absent"}
											</span>
										),
									},
									{
										key: "b",
										label: `Rep ${repOf(pair.bRunId)}`,
										render: (m: Membership) => (
											<span className="text-xs">
												{m.clusters[bi] ?? "absent"}
											</span>
										),
									},
								]}
								rows={visibleDiffering}
								rowKey={(m, i) => `${m.entityId}#${i}`}
								size="sm"
								total={differing.length}
								footer={
									differing.length > PAIR_DIFF_PREVIEW_N ? (
										<Button
											size="xs"
											variant="outline"
											onClick={() => setShowAll((s) => !s)}
										>
											{showAll ? "Collapse" : `Show all (${differing.length})`}
										</Button>
									) : undefined
								}
							/>
						</div>
					)}
				</>
			)}
		</Drawer>
	);
}

export function PartitionTab({ report }: { report: StabilityReport }) {
	const partition = report.partitionReport;
	const [pair, setPair] = useState<Pair | null>(null);
	/* R68 (owner @52): full tables expand INLINE (RunOnlyTable pattern). */
	const [pairsExpanded, setPairsExpanded] = useState(false);
	const [movedExpanded, setMovedExpanded] = useState(false);
	const [crispOpen, setCrispOpen] = useState(false);
	const [shapesOpen, setShapesOpen] = useState(false);
	const [missingExpanded, setMissingExpanded] = useState(false);
	const [entityId, setEntityId] = useState<string | null>(null);

	if (!partition) {
		return (
			<StateBlock
				kind={report.schemaOlderThanSnapshot ? "no-data" : "not_computed"}
				title="Partition report unavailable"
				hint="No saved grouping breakdown for this matrix. Recompute is explicit."
			/>
		);
	}
	if (partition.status === "not_applicable") {
		return (
			<StateBlock
				kind="empty"
				title="Partition not applicable"
				reason={
					partition.notApplicableReason === "empty_universe"
						? "The declared universe is empty."
						: "Fewer than 2 completed runs — nothing to compare."
				}
			/>
		);
	}
	if (partition.status === "measurement_error") {
		return (
			<div className="space-y-[var(--sp-4)]">
				<StateBlock
					kind="error"
					title="Partition measurement error"
					reason="ARI is not shown — the number would be meaningless. Fix extract/spec, then recompute."
				/>
				<DataTable
					columns={
						[
							{
								key: "code",
								label: "Code",
								render: (e) => (
									<Badge
										variant="outline"
										className={cn(
											"h-5 px-2 font-mono text-[11px]",
											TONE_BADGE_SOFT.error,
										)}
									>
										{e.code}
									</Badge>
								),
							},
							{ key: "message", label: "Message" },
							{
								key: "runId",
								label: "Run",
								render: (e) =>
									e.runId ? (
										<span className="font-mono text-[11px]">
											{e.runId.slice(0, 8)}
										</span>
									) : (
										"—"
									),
							},
							{
								key: "entityId",
								label: "Entity",
								render: (e) => e.entityId ?? "—",
							},
							{
								key: "count",
								label: "Count",
								num: true,
								render: (e) => e.count ?? "—",
							},
						] as Column<NonNullable<PartitionReport["errors"]>[number]>[]
					}
					rows={partition.errors ?? []}
					rowKey={(e, i) => `${e.code}-${i}`}
					size="sm"
				/>
			</div>
		);
	}

	const runIds = partition.heatmap.runIds;
	const runById = new Map(report.runs.map((r) => [r.runId, r]));
	const repOf = (id: string) => runById.get(id)?.rep ?? "?";
	const clusterRepOf = (i: number) =>
		runById.get(runIds[i] ?? "")?.rep ?? i + 1;
	const heatmapLabels = runIds.map((id) => `Rep ${repOf(id)}`);

	/* R52: presence state per run from memberships + run status — a null
	   cluster in a FINISHED run is absent (red); a run without a value yet
	   (running/error/aborted) is gray disabled, never a fake «absent». */
	const presenceOf = (m: Membership, i: number): PresenceState => {
		if (m.clusters[i] != null) return "present";
		const run = runById.get(runIds[i] ?? "");
		if (run && runInProgress(run.status)) return "running";
		if (run?.status === "error") return "error";
		if (run?.status === "done") return "absent";
		return "no-result";
	};

	const moved = partition.memberships
		.map((m) => ({ m, majority: majorityOf(m.clusters) }))
		.filter(
			({ m, majority }) =>
				majority != null && m.clusters.some((c) => c != null && c !== majority),
		);
	const missing = partition.memberships.filter((m) =>
		m.clusters.some((c) => c == null),
	);
	const worstPairs = [...partition.pairs]
		.sort((a, b) => a.ari - b.ari)
		.slice(0, 5);

	const identityKey =
		report.matchingRules.gates.find(
			(g) => g.field === report.matchingRules.identity,
		)?.field ?? report.matchingRules.gates[0]?.field;
	const entityLabel = (m: Membership): string => {
		if (identityKey && m.fields?.[identityKey] != null) {
			return formatFieldValueText(m.fields[identityKey]) ?? m.entityId;
		}
		return m.entityId;
	};

	const movedColumns: Column<(typeof moved)[number]>[] = [
		{
			key: "entity",
			label: "Entity",
			render: ({ m }) => {
				const label = entityLabel(m);
				const extraFields = Object.entries(m.fields ?? {}).filter(
					([k, v]) =>
						v != null &&
						!(k === identityKey && formatFieldValueText(v) === label),
				);
				return (
					<div>
						<span className="text-xs font-medium text-accent">{label}</span>
						{extraFields.map(([k, v]) => (
							<div key={k} className="text-[10px] text-muted-foreground">
								{k}: {formatFieldValueText(v) ?? "—"}
							</div>
						))}
					</div>
				);
			},
		},
		{
			key: "groups",
			label: "Group by run",
			render: ({ m, majority }) => (
				<RepSquares
					reps={m.clusters.map(
						(c, i): RepSquare => ({
							n: clusterRepOf(i),
							present: c != null && c === majority,
							group: c,
							state: c == null ? presenceOf(m, i) : undefined,
						}),
					)}
					group={majority}
				/>
			),
		},
	];
	const missingColumns: Column<Membership>[] = [
		{
			key: "entityId",
			label: "Entity",
			render: (m) => (
				<span className="text-xs font-medium">{entityLabel(m)}</span>
			),
		},
		{
			key: "present",
			label: "Present",
			render: (m) => (
				<span className="text-xs tabular-nums">
					{m.clusters.filter((c) => c != null).length}/{m.clusters.length}
				</span>
			),
		},
		{
			/* R52: the column is presence across ALL runs (1…N numbered
			   squares, green yes / red no / gray no-value), not absent-only. */
			key: "presence",
			label: "Presence by run",
			termKey: "presence",
			render: (m) => (
				<span className="flex flex-wrap gap-1">
					{m.clusters.map((c, i) => (
						<RunChip
							// biome-ignore lint/suspicious/noArrayIndexKey: static ordered series — recomputed wholesale, never reordered; index is the stable identity
							key={i}
							n={clusterRepOf(i)}
							present={c != null}
							state={presenceOf(m, i)}
						/>
					))}
				</span>
			),
		},
	];
	const pairColumns: Column<Pair>[] = [
		{
			key: "a",
			label: "Pair",
			render: (p) => (
				<span className="font-mono text-[11px]">
					Rep {repOf(p.aRunId)} × Rep {repOf(p.bRunId)}
				</span>
			),
		},
		{
			key: "ari",
			label: "ARI",
			termKey: "ari",
			num: true,
			render: (p) => (p.degenerate ? "—" : fmtScore(p.ari)),
		},
		{
			key: "f1",
			label: "F1",
			num: true,
			render: (p) => (p.degenerate ? "—" : fmtScore(p.f1)),
		},
		{ key: "intersectionSize", label: "Intersection", num: true },
		{
			key: "degenerate",
			label: "Degenerate",
			termKey: "degenerate",
			render: (p) =>
				p.degenerate ? (
					<Badge
						variant="outline"
						className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.warning)}
					>
						degenerate
					</Badge>
				) : (
					<span className="text-xs text-muted-foreground">no</span>
				),
		},
	];

	return (
		<div className="space-y-[var(--sp-5)]">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="text-base font-semibold">Partition</h2>
				<StatusBadge domain="partition" value={partition.status} />
			</div>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border bg-card px-3.5 py-2.5 text-xs">
				<KeyValue>
					ARI mean{" "}
					<b className="text-foreground tabular-nums">
						{fmtScore(partition.ari.mean)}
					</b>
				</KeyValue>
				<Badge
					variant="outline"
					className={cn(
						"h-5 px-2 text-[11px]",
						TONE_BADGE_SOFT[
							partition.ari.mean >= 0.9
								? "success"
								: partition.ari.mean >= 0.65
									? "warning"
									: "error"
						],
					)}
				>
					{ariWord(partition.ari.mean)}
				</Badge>
				<KeyValue>
					F1 mean{" "}
					<b className="text-foreground tabular-nums">
						{fmtScore(partition.f1.mean)}
					</b>
				</KeyValue>
				<KeyValue>
					range{" "}
					<b className="text-foreground tabular-nums">
						{fmtScore(partition.ari.min)}–{fmtScore(partition.ari.max)}
					</b>
				</KeyValue>
				<KeyValue>
					exact{" "}
					<b className="text-foreground tabular-nums">
						{partition.exactPairs}/{partition.pairCount}
					</b>
				</KeyValue>
				<KeyValue>
					degenerate{" "}
					<b className="text-foreground tabular-nums">
						{partition.degeneratePairs}
					</b>
				</KeyValue>
				<KeyValue>
					universe{" "}
					<b className="text-foreground tabular-nums">
						{partition.universeSize}
					</b>
				</KeyValue>
			</div>

			{report.schemaOlderThanSnapshot && partition.memberships.length === 0 && (
				<StateBlock
					kind="no-data"
					title="Memberships not persisted"
					hint="The snapshot predates per-run group persistence — the «which groups diverged» breakdown is unavailable. Recompute."
				/>
			)}

			{moved.length > 0 && (
				<Section
					title={
						<>
							Entities in different groups{" "}
							<Badge
								variant="outline"
								className="ml-1 h-5 px-2 text-[11px] tabular-nums"
							>
								{moved.length}
							</Badge>
						</>
					}
				>
					<DataTable
						columns={movedColumns}
						rows={movedExpanded ? moved : moved.slice(0, 6)}
						rowKey={({ m }, i) => `${m.entityId}#${i}`}
						stickyFirst
						size="sm"
						total={moved.length}
						onRowClick={({ m }) => setEntityId(m.entityId)}
						footer={
							<span className="flex flex-wrap items-center gap-3">
								<span>click a row for the full cluster-by-run breakdown</span>
								{moved.length > 6 && (
									<Button
										size="xs"
										variant="outline"
										onClick={() => setMovedExpanded((e) => !e)}
									>
										{movedExpanded ? "Collapse" : `Show all (${moved.length})`}
									</Button>
								)}
							</span>
						}
					/>
					<LegendRow className="mt-2" items={REP_SQUARES_LEGEND} />
				</Section>
			)}

			{missing.length > 0 && (
				<Section
					title={
						<>
							Missing from runs{" "}
							<Badge
								variant="outline"
								className="ml-1 h-5 px-2 text-[11px] tabular-nums"
							>
								{missing.length}
							</Badge>
						</>
					}
					subtitle="Presence across every run: green yes, red no, gray no value yet"
				>
					{/* R45/R52: ALL runs as numbered squares (present/absent/no-value
					    from memberships + run status); row click → entity drawer. */}
					<DataTable
						columns={missingColumns}
						rows={missingExpanded ? missing : missing.slice(0, 6)}
						rowKey={(m, i) => `${m.entityId}#${i}`}
						stickyFirst
						size="sm"
						total={missing.length}
						onRowClick={(m) => setEntityId(m.entityId)}
						footer={
							missing.length > 6 ? (
								<Button
									size="xs"
									variant="outline"
									onClick={() => setMissingExpanded((e) => !e)}
								>
									{missingExpanded
										? "Collapse"
										: `Show all (${missing.length})`}
								</Button>
							) : undefined
						}
					/>
					<LegendRow className="mt-2" items={PRESENCE_SQUARES_LEGEND} />
				</Section>
			)}

			<Section
				title={
					<>
						Worst pairs{" "}
						<Badge
							variant="outline"
							className="ml-1 h-5 px-2 text-[11px] tabular-nums"
						>
							{pairsExpanded
								? partition.pairs.length
								: `top ${worstPairs.length}`}
						</Badge>
					</>
				}
				subtitle={`Exact rate ${fmtPct(partition.exactPairRate)} across ${partition.pairCount} pairs`}
				actions={
					partition.pairs.length > worstPairs.length ? (
						<Button
							size="xs"
							variant="outline"
							onClick={() => setPairsExpanded((e) => !e)}
						>
							{pairsExpanded
								? "Collapse"
								: `All pairs (${partition.pairs.length})`}
						</Button>
					) : undefined
				}
			>
				<DataTable
					columns={pairColumns}
					rows={pairsExpanded ? partition.pairs : worstPairs}
					rowKey={(p) => `${p.aRunId}-${p.bRunId}`}
					size="sm"
					total={partition.pairs.length}
					onRowClick={setPair}
				/>
			</Section>

			<Section
				title="Pairwise ARI heatmap"
				subtitle="click a cell for the pair breakdown"
			>
				<AriHeatmap
					labels={heatmapLabels}
					values={partition.heatmap.values}
					onCellClick={(i, j) => {
						const p = partition.pairs.find(
							(x) =>
								(x.aRunId === runIds[i] && x.bRunId === runIds[j]) ||
								(x.aRunId === runIds[j] && x.bRunId === runIds[i]),
						);
						if (p) setPair(p);
					}}
				/>
			</Section>

			<div className="flex flex-wrap gap-2">
				<Button size="xs" variant="outline" onClick={() => setCrispOpen(true)}>
					Crisp resolutions ({partition.resolutions.length})
				</Button>
				<Button size="xs" variant="outline" onClick={() => setShapesOpen(true)}>
					Run shapes ({partition.runShapes.length})
				</Button>
			</div>

			<PairDrawer
				key={pair ? `${pair.aRunId}-${pair.bRunId}` : "closed"}
				pair={pair}
				report={report}
				open={pair != null}
				onOpenChange={(o) => !o && setPair(null)}
			/>

			<EntityDrawer
				entityId={entityId}
				partition={partition}
				runs={report.runs}
				report={report}
				gates={report.matchingRules.gates}
				itemContent={report.matchingRules.itemContent}
				baseRef={report.golden.target}
				open={entityId != null}
				onOpenChange={(o) => !o && setEntityId(null)}
			/>

			<Drawer
				open={crispOpen}
				onOpenChange={setCrispOpen}
				title="Crisp resolutions"
				description="Deterministic crisp collapse diagnostics"
			>
				<DataTable
					columns={
						[
							{
								key: "entityId",
								label: "Entity",
								render: (r) => (
									<span className="text-xs font-medium">{r.entityId}</span>
								),
							},
							{
								key: "runId",
								label: "Run",
								render: (r) => (
									<span className="font-mono text-[11px]">
										Rep {repOf(r.runId)}
									</span>
								),
							},
							{ key: "chosen", label: "Chosen" },
							{
								key: "candidates",
								label: "Candidates",
								render: (r) => (
									<span className="flex flex-col gap-0.5 text-[11px] text-secondary-foreground">
										{r.candidates.map((c) => (
											<span key={c.itemId}>
												{c.clusterValue}{" "}
												<span className="text-muted-foreground tabular-nums">
													({fmtScore(c.score, 2)})
												</span>
											</span>
										))}
									</span>
								),
							},
							{
								key: "rule",
								label: "Rule",
								render: (r) => (
									<span className="text-[11px] text-muted-foreground">
										{r.rule}
									</span>
								),
							},
						] as Column<PartitionReport["resolutions"][number]>[]
					}
					rows={partition.resolutions}
					rowKey={(r, i) => `${r.runId}-${r.entityId}-${i}`}
					size="sm"
				/>
			</Drawer>
			<Drawer
				open={shapesOpen}
				onOpenChange={setShapesOpen}
				title="Run shapes"
				description="Per-run item/cluster counts"
			>
				<DataTable
					columns={
						[
							{
								key: "runId",
								label: "Run",
								render: (r) => (
									<span className="font-mono text-[11px]">
										Rep {repOf(r.runId)}
									</span>
								),
							},
							{ key: "itemCount", label: "Items", num: true },
							{ key: "clusterCount", label: "Clusters", num: true },
							{
								key: "degenerate",
								label: "Degenerate",
								render: (r) =>
									r.degenerate ? (
										<Badge
											variant="outline"
											className={cn(
												"h-4 px-1.5 text-[10px]",
												TONE_BADGE_SOFT.warning,
											)}
										>
											degenerate
										</Badge>
									) : (
										<span className="text-xs text-muted-foreground">no</span>
									),
							},
						] as Column<PartitionReport["runShapes"][number]>[]
					}
					rows={partition.runShapes}
					rowKey={(r) => r.runId}
					size="sm"
				/>
			</Drawer>
		</div>
	);
}
