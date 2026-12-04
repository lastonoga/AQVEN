import {
	Drawer,
	FieldStructure,
	KeyValue,
	MediaValue,
	ScoreBar,
	StatusBadge,
} from "@/components/core";
import { Button } from "@/components/ui/button";
import {
	DiffChip,
	LegendRow,
	PRESENCE_LEGEND_ITEMS,
	PresenceStrip,
	type RepSquare,
	RepSquares,
} from "@/components/viz";
import { fmtScore } from "@/lib/format";
/**
 * ItemDrawer / EntityDrawer (§1.5, MX): presence timeline + matching rules
 * plain + nearest candidate ScoreBar (item); object fields (with <MediaValue>
 * support when gate.content / itemContent is declared) + mean/min J +
 * Cluster by run + worst pair added/removed chips (entity).
 */
import {
	type ContentDescriptor,
	type FieldRule,
	type IssueItem,
	type PartitionReport,
	type StabilityReport,
	isMediaBlobRef,
} from "@aqven/shared";

/** Active-run labels aligned with `issue.presence` (superseded runs excluded). */
export function itemPresenceLabels(runs: StabilityReport["runs"]): string[] {
	return runs
		.filter((r) => r.supersededBy === undefined)
		.map((r) => `Rep ${r.rep}`);
}

/** Per-cluster rep squares for an entity membership, deriving `n` from `heatmap.runIds`. */
export function entityRepSquares(
	membership: PartitionReport["memberships"][number],
	partition: PartitionReport | null,
	runs?: StabilityReport["runs"],
): { reps: RepSquare[]; majority: string | null } {
	const counts = new Map<string, number>();
	for (const c of membership.clusters)
		if (c != null) counts.set(c, (counts.get(c) ?? 0) + 1);
	let majority: string | null = null;
	let best = 0;
	for (const [c, k] of counts)
		if (k > best) {
			best = k;
			majority = c;
		}
	const runById = new Map((runs ?? []).map((r) => [r.runId, r]));
	const runIds = partition?.heatmap.runIds ?? [];
	const reps = membership.clusters.map((c, i) => ({
		n: runById.get(runIds[i] ?? "")?.rep ?? i + 1,
		present: c != null && c === majority,
		group: c ?? null,
	}));
	return { reps, majority };
}

export function ItemDrawer({
	issue,
	report,
	open,
	onOpenChange,
}: {
	issue: IssueItem | null;
	report: StabilityReport;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const labels = itemPresenceLabels(report.runs);
	const problemDesc = issue
		? (report.matchingRules.gates.find((g) => g.field === issue.problemField)
				?.content ?? report.matchingRules.itemContent?.[issue.problemField])
		: undefined;
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={issue?.text ?? "Item"}
			description="Item presence across runs"
		>
			{issue && (
				<>
					<div className="flex flex-wrap items-center gap-2">
						<StatusBadge
							domain="issueKind"
							value={String(issue.kind)}
							size="xs"
							soft
						/>
						<KeyValue>
							present in{" "}
							<b className="text-foreground tabular-nums">
								{issue.present} of {issue.runs}
							</b>{" "}
							runs
						</KeyValue>
						<KeyValue className="font-mono text-[10px]">{issue.id}</KeyValue>
					</div>
					{problemDesc && (
						<MediaValue
							value={issue.text}
							descriptor={problemDesc}
							variant="card"
							baseRef={report.golden.target}
						/>
					)}
					<div>
						<div className="mb-1.5 text-xs font-medium">
							Presence across runs
						</div>
						<PresenceStrip states={issue.presence} labels={labels} />
						<LegendRow className="mt-2" items={PRESENCE_LEGEND_ITEMS} />
					</div>
					<FieldStructure
						title="Likely mismatch"
						rows={[
							{ key: "field", value: issue.problemField, mono: true },
							{
								key: "closest candidate",
								value: (
									<ScoreBar
										score={issue.nearestScore}
										threshold={issue.threshold}
									/>
								),
							},
						]}
					/>
					<FieldStructure
						title="Matching rules (plain)"
						rows={[
							{ key: "identity", value: report.matchingRules.identity },
							{ key: "comparison", value: report.matchingRules.comparison },
							...report.matchingRules.gates.map((g) => ({
								key: g.field,
								value: (
									<span className="flex flex-col gap-0.5">
										<span>{g.rule}</span>
										<span className="text-[11px] text-muted-foreground">
											{g.method}
										</span>
									</span>
								),
							})),
						]}
					/>
				</>
			)}
		</Drawer>
	);
}

export function EntityDrawer({
	entityId,
	partition,
	runs,
	report,
	gates,
	itemContent,
	baseRef,
	open,
	onOpenChange,
	onOpenRawValues,
}: {
	entityId: string | null;
	partition: PartitionReport | null;
	runs?: StabilityReport["runs"];
	report?: StabilityReport;
	gates?: FieldRule[];
	itemContent?: Record<string, ContentDescriptor>;
	baseRef?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onOpenRawValues?: () => void;
}) {
	const entity =
		partition?.entities.find((e) => e.entityId === entityId) ?? null;
	const membership =
		partition?.memberships.find((m) => m.entityId === entityId) ?? null;

	// Fallback object fields for non-partitioned probes
	const fallbackFields = useFallbackEntityFields(entityId, entity, report);
	const fieldsRecord = entity?.fields ?? fallbackFields;

	let reps: RepSquare[] = [];
	let majority: string | null = null;
	if (membership) {
		({ reps, majority } = entityRepSquares(membership, partition, runs));
	}

	const descriptorOf = (key: string): ContentDescriptor | undefined =>
		itemContent?.[key] ??
		gates?.find((g) => g.field === key)?.content ??
		report?.golden.fieldContent?.[key];

	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			title={entityId ?? "Entity"}
			description="Entity details across runs"
		>
			{entity || fieldsRecord ? (
				<>
					{fieldsRecord && Object.keys(fieldsRecord).length > 0 && (
						<FieldStructure
							title="Object fields"
							rows={Object.entries(fieldsRecord).map(([key, value]) => {
								const desc = descriptorOf(key);
								const renderMedia =
									(desc != null && value != null && value !== "") ||
									isMediaBlobRef(value);
								const isObject = typeof value === "object" && value !== null;
								return {
									key,
									value: renderMedia ? (
										<MediaValue
											value={value}
											descriptor={desc}
											variant="card"
											baseRef={baseRef}
										/>
									) : value == null ? (
										"—"
									) : isObject ? (
										<pre className="max-h-64 overflow-auto rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed">
											{JSON.stringify(value, null, 2)}
										</pre>
									) : (
										String(value)
									),
									mono: !renderMedia && !isObject,
								};
							})}
						/>
					)}
					{entity && (
						<>
							<div className="grid grid-cols-2 gap-3">
								<div>
									<div className="mb-1 text-xs text-secondary-foreground">
										Mean J
									</div>
									<ScoreBar
										score={entity.meanJaccard}
										threshold={1}
										termKey="j"
									/>
								</div>
								<div>
									<div className="mb-1 text-xs text-secondary-foreground">
										Min J
									</div>
									<ScoreBar
										score={entity.minJaccard}
										threshold={1}
										termKey="j"
									/>
								</div>
							</div>
							{entity.exactNeighborhoodAllRuns && (
								<StatusBadge domain="check" value="passed" size="xs" />
							)}
						</>
					)}
					{membership && reps.length > 0 && (
						<div>
							<div className="mb-1.5 text-xs font-medium">Cluster by run</div>
							<RepSquares reps={reps} group={majority} />
						</div>
					)}
					{entity?.worstPair && (
						<FieldStructure
							title={`Worst pair (J ${fmtScore(entity.worstPair.jaccard)})`}
							rows={[
								{
									key: "runs",
									value: `${entity.worstPair.aRunId.slice(0, 8)} × ${entity.worstPair.bRunId.slice(0, 8)}`,
									mono: true,
								},
								{
									key: "added",
									value: entity.worstPair.added.length
										? entity.worstPair.added.join(", ")
										: "—",
								},
								{
									key: "removed",
									value: entity.worstPair.removed.length
										? entity.worstPair.removed.join(", ")
										: "—",
								},
							]}
						/>
					)}
					{entity?.worstPair && (
						<div className="flex flex-wrap gap-1.5">
							{entity.worstPair.added.map((n) => (
								<DiffChip key={`a-${n}`} kind="added">
									{n}
								</DiffChip>
							))}
							{entity.worstPair.removed.map((n) => (
								<DiffChip key={`r-${n}`} kind="removed">
									{n}
								</DiffChip>
							))}
						</div>
					)}
					{onOpenRawValues && (
						<Button size="sm" variant="outline" onClick={onOpenRawValues}>
							Open in Raw values →
						</Button>
					)}
				</>
			) : (
				<KeyValue>No entity data in this snapshot.</KeyValue>
			)}
		</Drawer>
	);
}

function useFallbackEntityFields(
	entityId: string | null,
	entity: NonNullable<PartitionReport["entities"]>[number] | null,
	report?: StabilityReport,
): Record<string, unknown> | null {
	if (!entityId || entity?.fields || !report) return null;
	const byRow = report.fieldsData.byItem.find((r) => r.entityId === entityId);
	if (byRow) {
		const cellWithFields = byRow.cells.find((c) => c.fields !== undefined);
		if (cellWithFields?.fields) return cellWithFields.fields;
	}
	const gi = report.golden.items?.find(
		(i) => i.id === entityId || i.name === entityId,
	);
	if (gi?.fields) return gi.fields;
	const rawRow = report.fieldsData.rawValues.find(
		(r) => r.goldenId === entityId || r.name === entityId,
	);
	const cand = rawRow?.cells.find((c) => c.candidate?.fields)?.candidate
		?.fields;
	if (cand) return cand;
	return null;
}
