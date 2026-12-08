/**
 * Custom viz surface (component-architecture §1.3, phase 4). Inline SVG/CSS,
 * no chart libraries: honest scales (R10/R37), bars-from-zero,
 * gaps-not-interpolated, responsive to container width, scroll only in the
 * heatmap's own wrapper (R27). Screens import from "@/components/viz".
 * Meter/AriMeter/ScoreBar/Delta live in core (meters.tsx); LegendRow is
 * re-exported from core so the viz surface is self-sufficient.
 */
export { Sparkline } from "./sparkline";
export { TrendLine } from "./trend-line";
export { BarChart } from "./bar-chart";
export { ChartBox } from "./chart-box";
export {
	AriHeatmap,
	ARI_BUCKET_COLORS,
	ariLegendItems,
} from "./heatmap";
export {
	PresenceStrip,
	PRESENCE_META,
	PRESENCE_LEGEND_ITEMS,
	QUEUED_META,
	QUEUED_LEGEND_ITEM,
} from "./presence-strip";
export {
	RunChip,
	RepSquares,
	REP_SQUARES_LEGEND,
	PRESENCE_SQUARES_LEGEND,
	type RepSquare,
} from "./rep-squares";
export { DiffSummary, DiffChip, type DiffKind } from "./diff";
export { WorkflowGraph, type WorkflowNode } from "./workflow-graph";
export {
	WorkflowDagGraph,
	allowedSetKeysOf,
	computeDagLayout,
	probePipelineToDag,
	type ComputedDagEdgeRoute,
	type ComputedDagGroupRect,
	type ComputedDagLayout,
	type ComputedDagNodeRect,
	type DagCardEdge,
	type DagCardGroup,
	type DagCardNode,
} from "./workflow-dag-graph";
export { LegendRow } from "@/components/core/glossary-term";
export type { FmtKind } from "./chart-utils";
