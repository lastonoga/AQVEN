import { StatusBadge } from "@/components/core";
import {
	type DagCardEdge,
	type DagCardNode,
	WorkflowDagGraph,
} from "@/components/viz";
import { fmtDuration, fmtUsd } from "@/lib/format";
import { statusMeta } from "@/lib/tones";
import type {
	PipelineGraphDto,
	PipelineGraphNodeDto,
	PipelineStageRollup,
} from "@aqven/shared";

/**
 * Compute topological columns (levels 0..K) for a Pipeline Stage DAG so
 * sequential chains flow left-to-right and parallel `.andAll` branches
 * stack vertically in the same column before joining.
 */
export function computePipelineDagColumns(graph: PipelineGraphDto): {
	columns: PipelineGraphNodeDto[][];
} {
	if (graph.nodes.length === 0) return { columns: [] };
	const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
	const memo = new Map<string, number>();
	const visiting = new Set<string>();

	const levelOf = (id: string): number => {
		const cached = memo.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		const node = nodeById.get(id);
		let maxParent = -1;
		for (const dep of node?.dependsOn ?? []) {
			if (nodeById.has(dep)) {
				maxParent = Math.max(maxParent, levelOf(dep));
			}
		}
		visiting.delete(id);
		const lvl = maxParent + 1;
		memo.set(id, lvl);
		return lvl;
	};

	let maxLevel = 0;
	for (const node of graph.nodes) {
		maxLevel = Math.max(maxLevel, levelOf(node.id));
	}

	const columns: PipelineGraphNodeDto[][] = Array.from(
		{ length: maxLevel + 1 },
		() => [],
	);
	for (const node of graph.nodes) {
		const col = memo.get(node.id) ?? 0;
		columns[col]?.push(node);
	}
	return { columns };
}

function dominantStageStatus(rollup: PipelineStageRollup): string {
	if (rollup.counts.running > 0) return "running";
	if (rollup.counts.suspended > 0) return "suspended";
	if (rollup.counts.error > 0) return "error";
	if (rollup.counts.blocked > 0) return "blocked";
	if (rollup.counts.done > 0) return "done";
	if (rollup.counts.skipped > 0) return "skipped";
	return "pending";
}

export function PipelineDagGraph({
	graph,
	stages,
	selectedStageId,
	onSelectStage,
}: {
	graph: PipelineGraphDto;
	stages?: PipelineStageRollup[];
	selectedStageId?: string | null;
	onSelectStage?: (stageId: string | null) => void;
}) {
	const stageById = new Map((stages ?? []).map((s) => [s.stageId, s]));
	const hasRunData = Boolean(stages && stages.length > 0);

	const dagNodes: DagCardNode[] = graph.nodes.map((node) => {
		const rollup = stageById.get(node.id);
		const domStatus = rollup ? dominantStageStatus(rollup) : null;
		const meta = domStatus ? statusMeta("pipelineStage", domStatus) : null;
		const primaryMetric =
			rollup?.metrics.find((m) => m.primary) ?? rollup?.metrics[0];
		const totalEvaluated = rollup
			? rollup.counts.done +
				rollup.counts.suspended +
				rollup.counts.blocked +
				rollup.counts.error +
				rollup.counts.skipped +
				rollup.counts.running
			: 0;

		const subtitleParts: string[] = [];
		const distinctTarget =
			node.probeId && node.probeId !== node.id
				? node.probeId
				: node.label !== node.id
					? node.label
					: null;
		if (distinctTarget) subtitleParts.push(distinctTarget);
		if (node.onCheckFail) subtitleParts.push(`gate:${node.onCheckFail}`);
		if (node.conditional) subtitleParts.push("when");

		const tipText = [
			`${node.label} (${node.kind}${node.probeId ? ` · ${node.probeId}` : ""})`,
			node.onCheckFail ? `onCheckFail=${node.onCheckFail}` : null,
			meta ? `status: ${meta.label}` : null,
		]
			.filter(Boolean)
			.join(" · ");

		return {
			id: node.id,
			title: node.id,
			badge: node.kind,
			badgeTone: node.kind === "probe" ? "info" : "neutral",
			subtitle: subtitleParts.join(" · ") || undefined,
			status: domStatus
				? { domain: "pipelineStage", value: domStatus }
				: undefined,
			groupTag: node.branchKey ? `branch:${node.branchKey}` : undefined,
			tip: tipText,
			dataAttr: { "data-pipeline-node": node.id },
			footer: rollup ? (
				<div className="space-y-1 text-[11px] text-foreground">
					<div className="flex items-center justify-between gap-1">
						<span className="font-medium tabular-nums">
							{rollup.counts.done}/{totalEvaluated} done
						</span>
						<div className="flex shrink-0 items-center gap-1">
							{rollup.counts.running > 0 && (
								<StatusBadge
									domain="pipelineStage"
									value="running"
									size="xs"
									soft
								/>
							)}
							{rollup.counts.suspended > 0 && (
								<StatusBadge
									domain="pipelineStage"
									value="suspended"
									size="xs"
									soft
								/>
							)}
							{rollup.counts.blocked > 0 && (
								<StatusBadge
									domain="pipelineStage"
									value="blocked"
									size="xs"
									soft
								/>
							)}
							{rollup.counts.error > 0 && (
								<StatusBadge
									domain="pipelineStage"
									value="error"
									size="xs"
									soft
								/>
							)}
						</div>
					</div>
					<div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground tabular-nums">
						<span className="truncate">
							{primaryMetric
								? `${primaryMetric.label}: ${Number(primaryMetric.p50.toFixed(2))}`
								: rollup.checks.length > 0
									? `checks ${rollup.checks.filter((c) => c.failed === 0).length}/${rollup.checks.length}`
									: "—"}
						</span>
						<span className="shrink-0">
							{rollup.durationMs ? fmtDuration(rollup.durationMs.p50) : ""}
							{rollup.costUsd > 0 ? ` · ${fmtUsd(rollup.costUsd, 3)}` : ""}
						</span>
					</div>
				</div>
			) : (
				<span className="tabular-nums">
					{node.checks?.length ?? 0} checks · {node.metrics?.length ?? 0}{" "}
					metrics
				</span>
			),
		};
	});

	const dagEdges: DagCardEdge[] = graph.edges.map((e) => ({
		from: e.from,
		to: e.to,
		conditional: e.conditional,
		dataAttr: { "data-pipeline-edge": `${e.from}->${e.to}` },
	}));

	return (
		<WorkflowDagGraph
			nodes={dagNodes}
			edges={dagEdges}
			selectedNodeId={selectedStageId}
			onSelectNode={onSelectStage}
			cardW={240}
			cardH={hasRunData ? 132 : 94}
			emptyText="Pipeline declares no stages."
		/>
	);
}
