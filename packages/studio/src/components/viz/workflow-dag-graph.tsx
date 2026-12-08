import {
	TONE_BADGE_SOFT,
	TONE_BORDER,
	TONE_TEXT,
	Tip,
	statusIcon,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { type StatusDomain, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import type { StepContract, Tone } from "@aqven/shared";
import type { ReactNode } from "react";

export interface DagCardNode {
	id: string;
	/** Target step id passed to `onSelectNode` (defaults to `id`). */
	selectId?: string;
	title: string;
	badge: string;
	badgeTone?: Tone;
	secondaryBadge?: { label: string; tone: Tone };
	subtitle?: string;
	status?: { domain: StatusDomain; value: string };
	toneBorder?: Tone;
	groupTag?: string;
	tip?: string;
	dataAttr?: Record<string, string>;
	footer?: ReactNode;
}

export interface DagCardEdge {
	from: string;
	to: string;
	conditional?: boolean;
	loopback?: boolean;
	label?: string;
	dataAttr?: Record<string, string>;
}

export interface DagCardGroup {
	id: string;
	/** Target step id passed to `onSelectNode` when clicking the group header (defaults to `id`). */
	selectId?: string;
	title: string;
	badge: string;
	badgeTone?: Tone;
	secondaryBadge?: { label: string; tone: Tone };
	subtitle?: string;
	tip?: string;
	memberIds: readonly string[];
	/** Nesting level above inner groups (`0` = innermost group, `1` = wraps a `0` group). */
	nestLevel?: number;
	dataAttr?: Record<string, string>;
}

export interface ComputedDagNodeRect {
	x: number;
	y: number;
	w: number;
	h: number;
	col: number;
	row: number;
}

export interface ComputedDagGroupRect {
	group: DagCardGroup;
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface ComputedDagEdgeRoute {
	edge: DagCardEdge;
	d: string;
	arrowPoints: string;
	labelPos?: { x: number; y: number };
	yStart: number;
	yEnd: number;
	xTip: number;
}

export interface ComputedDagLayout {
	canvasW: number;
	canvasH: number;
	columns: string[][];
	nodeRects: Map<string, ComputedDagNodeRect>;
	groupRects: Map<string, ComputedDagGroupRect>;
	edgeRoutes: ComputedDagEdgeRoute[];
}

const DEFAULT_CARD_W = 228;
const DEFAULT_CARD_H = 92;
const DEFAULT_COL_GAP = 60;
const GROUPED_COL_GAP = 66;
const DEFAULT_ROW_GAP = 18;
const PAD_X = 16;
const PAD_Y = 16;
const GROUP_PAD_X = 12;
const GROUP_HEADER_INSET = 32;
const GROUP_PAD_BOTTOM = 12;
const GROUP_NEST_STEP_X = 10;
const GROUP_NEST_STEP_TOP = 28;
const GROUP_NEST_STEP_BOTTOM = 10;
const PORT_STEP = 12;
const PORT_MARGIN = 18;
const ARROW_LEN = 7;
const ARROW_HALF = 3.5;
const STUB = 8;
const TIP_GAP = 1.5;

function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

export function allowedSetKeysOf(
	allowedSets: StepContract["allowedSets"],
): string[] {
	if (!allowedSets) return [];
	if (Array.isArray(allowedSets)) return allowedSets.map(String);
	if (typeof allowedSets === "object") return Object.keys(allowedSets);
	return [];
}

/**
 * Deterministic Sugiyama layered DAG layout with:
 * - virtual pass-through lane waypoints (dummy nodes for `span > 1` skip-edges),
 * - 3-pass barycenter crossing minimization,
 * - separated multi-edge attachment ports + horizontal-stub cubic Beziers,
 * - compound sub-workflow container frames (`DagCardGroup`) enclosing nested
 *   parallel branches, pre-steps, batch workers, and `critic-loop` feedback arcs.
 */
export function computeDagLayout(options: {
	nodes: readonly DagCardNode[];
	edges: readonly DagCardEdge[];
	groups?: readonly DagCardGroup[];
	cardW?: number;
	cardH?: number;
	colGap?: number;
	rowGap?: number;
}): ComputedDagLayout {
	const {
		nodes,
		edges,
		groups = [],
		cardW = DEFAULT_CARD_W,
		cardH = DEFAULT_CARD_H,
	} = options;

	if (nodes.length === 0) {
		return {
			canvasW: 0,
			canvasH: 0,
			columns: [],
			nodeRects: new Map(),
			groupRects: new Map(),
			edgeRoutes: [],
		};
	}

	const nodeById = new Map(nodes.map((n) => [n.id, n]));
	const activeGroups = groups.filter((g) =>
		g.memberIds.some((id) => nodeById.has(id)),
	);
	const maxNestLevel =
		activeGroups.length > 0
			? Math.max(0, ...activeGroups.map((g) => g.nestLevel ?? 0))
			: -1;

	const colGap =
		options.colGap ??
		(activeGroups.length > 0 ? GROUPED_COL_GAP : DEFAULT_COL_GAP);

	const forwardEdges = edges.filter(
		(e) => !e.loopback && nodeById.has(e.from) && nodeById.has(e.to),
	);
	const loopbackEdges = edges.filter(
		(e) => Boolean(e.loopback) && nodeById.has(e.from) && nodeById.has(e.to),
	);

	// 1. Longest-path topological rank assignment on forward edges
	const predsByNode = new Map<string, string[]>();
	for (const e of forwardEdges) {
		const list = predsByNode.get(e.to);
		if (list) list.push(e.from);
		else predsByNode.set(e.to, [e.from]);
	}

	const colById = new Map<string, number>();
	const visiting = new Set<string>();
	const rankOf = (id: string): number => {
		const cached = colById.get(id);
		if (cached !== undefined) return cached;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		let maxPred = -1;
		for (const p of predsByNode.get(id) ?? []) {
			if (p !== id) {
				maxPred = Math.max(maxPred, rankOf(p));
			}
		}
		visiting.delete(id);
		const col = maxPred + 1;
		colById.set(id, col);
		return col;
	};

	let maxCol = 0;
	for (const n of nodes) {
		maxCol = Math.max(maxCol, rankOf(n.id));
	}

	const realColumns: string[][] = Array.from({ length: maxCol + 1 }, () => []);
	for (const n of nodes) {
		realColumns[colById.get(n.id) ?? 0]?.push(n.id);
	}

	// 2. Insert virtual pass-through lane slots for skip-edges (`dstCol - srcCol > 1`)
	const laneColumns: string[][] = realColumns.map((col) => [...col]);
	const vPreds = new Map<string, string[]>();
	const vSuccs = new Map<string, string[]>();
	const edgeWaypoints = new Map<number, string[]>();

	const linkVirtual = (u: string, v: string) => {
		const p = vPreds.get(v);
		if (p) p.push(u);
		else vPreds.set(v, [u]);
		const s = vSuccs.get(u);
		if (s) s.push(v);
		else vSuccs.set(u, [v]);
	};

	forwardEdges.forEach((edge, edgeIdx) => {
		const cFrom = colById.get(edge.from) ?? 0;
		const cTo = colById.get(edge.to) ?? 0;
		if (cTo <= cFrom) return;
		if (cTo === cFrom + 1) {
			linkVirtual(edge.from, edge.to);
			return;
		}
		const chain: string[] = [];
		let prev = edge.from;
		for (let c = cFrom + 1; c < cTo; c++) {
			const dummyId = `__dummy:${edgeIdx}@${c}`;
			laneColumns[c]?.push(dummyId);
			linkVirtual(prev, dummyId);
			chain.push(dummyId);
			prev = dummyId;
		}
		linkVirtual(prev, edge.to);
		edgeWaypoints.set(edgeIdx, chain);
	});

	// 3. 3-pass Barycenter ordering (forward -> backward -> forward)
	const declIndex = new Map<string, number>();
	let seq = 0;
	for (const col of laneColumns) {
		for (const id of col) {
			declIndex.set(id, seq++);
		}
	}

	const rowIndexOf = (colIdx: number): Map<string, number> => {
		const map = new Map<string, number>();
		laneColumns[colIdx]?.forEach((id, idx) => map.set(id, idx));
		return map;
	};

	const meanPos = (
		neighbors: readonly string[] | undefined,
		posMap: ReadonlyMap<string, number>,
	): number | null => {
		if (!neighbors || neighbors.length === 0) return null;
		let sum = 0;
		let count = 0;
		for (const nb of neighbors) {
			const p = posMap.get(nb);
			if (p !== undefined) {
				sum += p;
				count += 1;
			}
		}
		return count > 0 ? sum / count : null;
	};

	for (let c = 1; c <= maxCol; c++) {
		const prevPos = rowIndexOf(c - 1);
		laneColumns[c]?.sort((a, b) => {
			const ma = meanPos(vPreds.get(a), prevPos);
			const mb = meanPos(vPreds.get(b), prevPos);
			if (ma !== null && mb !== null && ma !== mb) return ma - mb;
			return (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0);
		});
	}

	for (let c = maxCol - 1; c >= 0; c--) {
		const nextPos = rowIndexOf(c + 1);
		const prevPos = c > 0 ? rowIndexOf(c - 1) : new Map<string, number>();
		laneColumns[c]?.sort((a, b) => {
			const sa = meanPos(vSuccs.get(a), nextPos);
			const sb = meanPos(vSuccs.get(b), nextPos);
			const pa = meanPos(vPreds.get(a), prevPos);
			const pb = meanPos(vPreds.get(b), prevPos);
			const scoreA =
				pa !== null && sa !== null ? pa * 0.7 + sa * 0.3 : (pa ?? sa);
			const scoreB =
				pb !== null && sb !== null ? pb * 0.7 + sb * 0.3 : (pb ?? sb);
			if (scoreA !== null && scoreB !== null && scoreA !== scoreB) {
				return scoreA - scoreB;
			}
			return (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0);
		});
	}

	for (let c = 1; c <= maxCol; c++) {
		const prevPos = rowIndexOf(c - 1);
		laneColumns[c]?.sort((a, b) => {
			const ma = meanPos(vPreds.get(a), prevPos);
			const mb = meanPos(vPreds.get(b), prevPos);
			if (ma !== null && mb !== null && ma !== mb) return ma - mb;
			return (declIndex.get(a) ?? 0) - (declIndex.get(b) ?? 0);
		});
	}

	// If any single column stacks nodes belonging to different groups, add vertical clearance for group headers
	const innermostGroupOfNode = new Map<string, string>();
	for (const g of [...activeGroups].sort(
		(a, b) => (a.nestLevel ?? 0) - (b.nestLevel ?? 0),
	)) {
		for (const id of g.memberIds) {
			if (!innermostGroupOfNode.has(id)) {
				innermostGroupOfNode.set(id, g.id);
			}
		}
	}
	const hasStackedDistinctGroups = laneColumns.some((col) => {
		const realIds = col.filter((id) => !id.startsWith("__dummy:"));
		if (realIds.length < 2) return false;
		for (let i = 1; i < realIds.length; i++) {
			const gPrev = innermostGroupOfNode.get(realIds[i - 1] ?? "");
			const gCurr = innermostGroupOfNode.get(realIds[i] ?? "");
			if (gPrev !== gCurr && (gPrev !== undefined || gCurr !== undefined)) {
				return true;
			}
		}
		return false;
	});

	const rowGap =
		options.rowGap ??
		(hasStackedDistinctGroups
			? DEFAULT_ROW_GAP + GROUP_HEADER_INSET + GROUP_PAD_BOTTOM
			: DEFAULT_ROW_GAP);

	// 4. Compute exact slot rectangles for real cards and virtual lane slots
	const outerPadX =
		maxNestLevel >= 0
			? PAD_X + GROUP_PAD_X + maxNestLevel * GROUP_NEST_STEP_X
			: PAD_X;
	const outerPadTop =
		maxNestLevel >= 0
			? PAD_Y + GROUP_HEADER_INSET + maxNestLevel * GROUP_NEST_STEP_TOP
			: PAD_Y;

	const maxLanes = Math.max(1, ...laneColumns.map((c) => c.length));
	const innerW =
		laneColumns.length * cardW + Math.max(0, laneColumns.length - 1) * colGap;
	const innerH = maxLanes * cardH + Math.max(0, maxLanes - 1) * rowGap;

	const slotRects = new Map<string, ComputedDagNodeRect>();
	const nodeRects = new Map<string, ComputedDagNodeRect>();

	laneColumns.forEach((col, colIdx) => {
		const colH = col.length * cardH + Math.max(0, col.length - 1) * rowGap;
		const topOffset = outerPadTop + Math.round((innerH - colH) / 2);
		const x = outerPadX + colIdx * (cardW + colGap);
		col.forEach((id, rowIdx) => {
			const rect: ComputedDagNodeRect = {
				x,
				y: topOffset + rowIdx * (cardH + rowGap),
				w: cardW,
				h: cardH,
				col: colIdx,
				row: rowIdx,
			};
			slotRects.set(id, rect);
			if (!id.startsWith("__dummy:")) {
				nodeRects.set(id, rect);
			}
		});
	});

	// 5. Separated source/target attachment ports
	const outgoingByNode = new Map<string, number[]>();
	const incomingByNode = new Map<string, number[]>();
	forwardEdges.forEach((edge, idx) => {
		const cFrom = colById.get(edge.from) ?? 0;
		const cTo = colById.get(edge.to) ?? 0;
		if (cTo <= cFrom) return;
		const out = outgoingByNode.get(edge.from);
		if (out) out.push(idx);
		else outgoingByNode.set(edge.from, [idx]);
		const inc = incomingByNode.get(edge.to);
		if (inc) inc.push(idx);
		else incomingByNode.set(edge.to, [idx]);
	});

	const outPortY = new Map<number, number>();
	const inPortY = new Map<number, number>();

	for (const [nodeId, edgeIdxs] of outgoingByNode.entries()) {
		const srcRect = nodeRects.get(nodeId);
		if (!srcRect) continue;
		const sorted = [...edgeIdxs].sort((a, b) => {
			const wpA = edgeWaypoints.get(a)?.[0] ?? forwardEdges[a]?.to ?? "";
			const wpB = edgeWaypoints.get(b)?.[0] ?? forwardEdges[b]?.to ?? "";
			return (slotRects.get(wpA)?.y ?? 0) - (slotRects.get(wpB)?.y ?? 0);
		});
		const center = srcRect.y + srcRect.h / 2;
		sorted.forEach((eIdx, rank) => {
			const offset = (rank - (sorted.length - 1) / 2) * PORT_STEP;
			outPortY.set(
				eIdx,
				clamp(
					Math.round(center + offset),
					srcRect.y + PORT_MARGIN,
					srcRect.y + srcRect.h - PORT_MARGIN,
				),
			);
		});
	}

	for (const [nodeId, edgeIdxs] of incomingByNode.entries()) {
		const dstRect = nodeRects.get(nodeId);
		if (!dstRect) continue;
		const sorted = [...edgeIdxs].sort((a, b) => {
			const wpsA = edgeWaypoints.get(a);
			const prevA =
				wpsA && wpsA.length > 0
					? (wpsA[wpsA.length - 1] as string)
					: (forwardEdges[a]?.from ?? "");
			const wpsB = edgeWaypoints.get(b);
			const prevB =
				wpsB && wpsB.length > 0
					? (wpsB[wpsB.length - 1] as string)
					: (forwardEdges[b]?.from ?? "");
			return (slotRects.get(prevA)?.y ?? 0) - (slotRects.get(prevB)?.y ?? 0);
		});
		const center = dstRect.y + dstRect.h / 2;
		sorted.forEach((eIdx, rank) => {
			const offset = (rank - (sorted.length - 1) / 2) * PORT_STEP;
			inPortY.set(
				eIdx,
				clamp(
					Math.round(center + offset),
					dstRect.y + PORT_MARGIN,
					dstRect.y + dstRect.h - PORT_MARGIN,
				),
			);
		});
	}

	// 6. Smooth horizontal-stub cubic Bezier routes + polygon arrowheads
	const edgeRoutes: ComputedDagEdgeRoute[] = [];

	const cubicLink = (
		ax: number,
		ay: number,
		bx: number,
		by: number,
	): string => {
		const s1 = ax + STUB;
		const s2 = bx - STUB;
		const midX = Math.round(((s1 + s2) / 2) * 10) / 10;
		return `L ${s1} ${ay} C ${midX} ${ay}, ${midX} ${by}, ${s2} ${by} L ${bx} ${by}`;
	};

	forwardEdges.forEach((edge, idx) => {
		const src = nodeRects.get(edge.from);
		const dst = nodeRects.get(edge.to);
		if (!src || !dst) return;

		const xStart = src.x + src.w;
		const yStart = outPortY.get(idx) ?? Math.round(src.y + src.h / 2);
		const xTip = dst.x - TIP_GAP;
		const xEnd = xTip - ARROW_LEN;
		const yEnd = inPortY.get(idx) ?? Math.round(dst.y + dst.h / 2);

		const waypoints = edgeWaypoints.get(idx) ?? [];
		let d = `M ${xStart} ${yStart}`;

		if (waypoints.length === 0) {
			d += ` ${cubicLink(xStart, yStart, xEnd, yEnd)}`;
		} else {
			let cx = xStart;
			let cy = yStart;
			for (const wpId of waypoints) {
				const wp = slotRects.get(wpId);
				if (!wp) continue;
				const wy = Math.round(wp.y + wp.h / 2);
				d += ` ${cubicLink(cx, cy, wp.x, wy)} L ${wp.x + wp.w} ${wy}`;
				cx = wp.x + wp.w;
				cy = wy;
			}
			d += ` ${cubicLink(cx, cy, xEnd, yEnd)}`;
		}

		const arrowPoints = `${xTip},${yEnd} ${xEnd},${yEnd - ARROW_HALF} ${xEnd},${yEnd + ARROW_HALF}`;
		edgeRoutes.push({
			edge,
			d,
			arrowPoints,
			yStart,
			yEnd,
			xTip,
		});
	});

	// 7. Loopback feedback arcs (e.g. writer -> critic `revise` below the cards)
	const loopRailByEdgeIdx = new Map<number, number>();
	let maxLoopBottom = 0;

	loopbackEdges.forEach((edge, loopIdx) => {
		const src = nodeRects.get(edge.from);
		const dst = nodeRects.get(edge.to);
		if (!src || !dst) return;
		const sameCard = edge.from === edge.to;
		const x1 = sameCard
			? Math.round(src.x + src.w * 0.72)
			: Math.round(src.x + src.w / 2);
		const y1 = src.y + src.h;
		const x2 = sameCard
			? Math.round(dst.x + dst.w * 0.28)
			: Math.round(dst.x + dst.w / 2);
		const yTip = dst.y + dst.h + TIP_GAP;
		const yEnd = yTip + ARROW_LEN;
		const yRail = Math.max(y1, dst.y + dst.h) + 22 + loopIdx * 14;
		const dir = x2 <= x1 ? -1 : 1;
		const r = Math.min(10, Math.abs(x1 - x2) / 4 || 6);

		const d = [
			`M ${x1} ${y1}`,
			`L ${x1} ${yRail - r}`,
			`Q ${x1} ${yRail} ${x1 + dir * r} ${yRail}`,
			`L ${x2 - dir * r} ${yRail}`,
			`Q ${x2} ${yRail} ${x2} ${yRail - r}`,
			`L ${x2} ${yEnd}`,
		].join(" ");
		const arrowPoints = `${x2},${yTip} ${x2 - ARROW_HALF},${yEnd} ${x2 + ARROW_HALF},${yEnd}`;

		loopRailByEdgeIdx.set(loopIdx, yRail);
		maxLoopBottom = Math.max(maxLoopBottom, yRail + 14);

		edgeRoutes.push({
			edge,
			d,
			arrowPoints,
			labelPos: edge.label
				? { x: Math.round((x1 + x2) / 2), y: yRail - 4 }
				: undefined,
			yStart: y1,
			yEnd,
			xTip: x2,
		});
	});

	// 8. Compute compound group container frames enclosing member cards + internal loopback arcs
	const groupRects = new Map<string, ComputedDagGroupRect>();
	let maxGroupRight = 0;
	let maxGroupBottom = 0;

	const sortedGroups = [...activeGroups].sort(
		(a, b) => (a.nestLevel ?? 0) - (b.nestLevel ?? 0),
	);

	for (const group of sortedGroups) {
		const memberSet = new Set(group.memberIds);
		let minX = Number.POSITIVE_INFINITY;
		let minY = Number.POSITIVE_INFINITY;
		let maxX = Number.NEGATIVE_INFINITY;
		let maxY = Number.NEGATIVE_INFINITY;

		for (const id of group.memberIds) {
			const rect = nodeRects.get(id);
			if (!rect) continue;
			minX = Math.min(minX, rect.x);
			minY = Math.min(minY, rect.y);
			maxX = Math.max(maxX, rect.x + rect.w);
			maxY = Math.max(maxY, rect.y + rect.h);
		}
		if (!Number.isFinite(minX)) continue;

		loopbackEdges.forEach((edge, loopIdx) => {
			if (memberSet.has(edge.from) && memberSet.has(edge.to)) {
				const railY = loopRailByEdgeIdx.get(loopIdx);
				if (railY !== undefined) {
					maxY = Math.max(maxY, railY + 8);
				}
			}
		});

		const nest = group.nestLevel ?? 0;
		const padX = GROUP_PAD_X + nest * GROUP_NEST_STEP_X;
		const padTop = GROUP_HEADER_INSET + nest * GROUP_NEST_STEP_TOP;
		const padBottom = GROUP_PAD_BOTTOM + nest * GROUP_NEST_STEP_BOTTOM;

		const gx = minX - padX;
		const gy = minY - padTop;
		const gw = maxX - minX + padX * 2;
		const gh = maxY - minY + padTop + padBottom;

		groupRects.set(group.id, { group, x: gx, y: gy, w: gw, h: gh });
		maxGroupRight = Math.max(maxGroupRight, gx + gw);
		maxGroupBottom = Math.max(maxGroupBottom, gy + gh);
	}

	const cardsRight = outerPadX + innerW;
	const cardsBottom = outerPadTop + innerH;
	const canvasW = Math.max(cardsRight, maxGroupRight) + PAD_X;
	const canvasH = Math.max(cardsBottom, maxGroupBottom, maxLoopBottom) + PAD_Y;

	return {
		canvasW,
		canvasH,
		columns: realColumns.map((col) =>
			[...col].sort(
				(a, b) => (nodeRects.get(a)?.row ?? 0) - (nodeRects.get(b)?.row ?? 0),
			),
		),
		nodeRects,
		groupRects,
		edgeRoutes,
	};
}

export function WorkflowDagGraph({
	nodes,
	edges,
	groups = [],
	selectedNodeId,
	onSelectNode,
	cardW = DEFAULT_CARD_W,
	cardH = DEFAULT_CARD_H,
	emptyText = "No workflow steps declared.",
	className,
}: {
	nodes: readonly DagCardNode[];
	edges: readonly DagCardEdge[];
	groups?: readonly DagCardGroup[];
	selectedNodeId?: string | null;
	onSelectNode?: (id: string | null) => void;
	cardW?: number;
	cardH?: number;
	emptyText?: string;
	className?: string;
}) {
	if (nodes.length === 0) {
		return (
			<div
				className={cn(
					"rounded-lg border border-border bg-card px-4 py-6 text-xs text-muted-foreground",
					className,
				)}
			>
				{emptyText}
			</div>
		);
	}

	const layout = computeDagLayout({ nodes, edges, groups, cardW, cardH });
	// Render outer groups first, inner groups above them
	const orderedGroups = [...layout.groupRects.values()].sort(
		(a, b) => (b.group.nestLevel ?? 0) - (a.group.nestLevel ?? 0),
	);

	return (
		<div
			className={cn(
				"overflow-x-auto rounded-lg border border-border bg-card p-2",
				className,
			)}
		>
			<div
				className="relative"
				style={{
					width: `${layout.canvasW}px`,
					height: `${layout.canvasH}px`,
				}}
			>
				{/* Layer 1: Compound sub-workflow group frames */}
				{orderedGroups.map(({ group, x, y, w, h }) => {
					const targetId = group.selectId ?? group.id;
					const selected = selectedNodeId === targetId;
					const headerButton = (
						<button
							type="button"
							{...(group.dataAttr ?? {})}
							onClick={() =>
								onSelectNode?.(selectedNodeId === targetId ? null : targetId)
							}
							className={cn(
								"pointer-events-auto flex w-full items-center justify-between gap-2 rounded-t-xl border-b border-dashed border-accent/25 bg-accent/[0.05] px-2.5 py-1 text-left transition-colors",
								onSelectNode && "cursor-pointer hover:bg-accent/10",
							)}
						>
							<div className="flex min-w-0 flex-1 items-center gap-1.5">
								<span className="min-w-0 truncate font-mono text-[11px] font-semibold text-accent">
									{group.title}
								</span>
								{group.subtitle && (
									<span className="shrink-0 font-mono text-[10px] text-muted-foreground">
										· {group.subtitle}
									</span>
								)}
							</div>
							<div className="flex shrink-0 items-center gap-1">
								{group.secondaryBadge && (
									<Badge
										variant="outline"
										className={cn(
											"h-4 px-1.5 font-mono text-[9px]",
											TONE_BADGE_SOFT[group.secondaryBadge.tone],
										)}
									>
										{group.secondaryBadge.label}
									</Badge>
								)}
								<Badge
									variant="outline"
									className={cn(
										"h-4 px-1.5 font-mono text-[9px]",
										TONE_BADGE_SOFT[group.badgeTone ?? "neutral"],
									)}
								>
									{group.badge}
								</Badge>
							</div>
						</button>
					);

					return (
						<div
							key={group.id}
							style={{
								left: `${x}px`,
								top: `${y}px`,
								width: `${w}px`,
								height: `${h}px`,
							}}
							className={cn(
								"pointer-events-none absolute z-[1] rounded-xl border border-dashed border-accent/35 bg-accent/[0.025] transition-colors",
								selected &&
									"border-accent bg-accent/[0.06] ring-2 ring-accent/30",
							)}
						>
							{group.tip ? (
								<Tip content={group.tip}>{headerButton}</Tip>
							) : (
								headerButton
							)}
						</div>
					);
				})}

				{/* Layer 2: SVG connectors and arrowheads */}
				<svg
					aria-hidden
					width={layout.canvasW}
					height={layout.canvasH}
					className="pointer-events-none absolute inset-0 z-[5]"
				>
					<title>Workflow DAG connectors</title>
					{layout.edgeRoutes.map((route) => {
						const key = `${route.edge.from}->${route.edge.to}${route.edge.loopback ? ":loop" : ""}`;
						const strokeColor = route.edge.loopback
							? "var(--accent)"
							: "var(--color-chart-track-border)";
						return (
							<g key={key}>
								<path
									{...(route.edge.dataAttr ?? {})}
									d={route.d}
									fill="none"
									stroke={strokeColor}
									strokeWidth={1.75}
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeDasharray={
										route.edge.conditional || route.edge.loopback
											? "5 3"
											: undefined
									}
								/>
								<polygon points={route.arrowPoints} fill={strokeColor} />
								{route.labelPos && route.edge.label && (
									<text
										x={route.labelPos.x}
										y={route.labelPos.y}
										textAnchor="middle"
										className="fill-accent font-mono text-[9px] font-medium"
									>
										{route.edge.label}
									</text>
								)}
							</g>
						);
					})}
				</svg>

				{/* Layer 3: Opaque clickable step cards */}
				{nodes.map((node) => {
					const rect = layout.nodeRects.get(node.id);
					if (!rect) return null;
					const targetId = node.selectId ?? node.id;
					const selected =
						selectedNodeId === targetId || selectedNodeId === node.id;
					const stMeta = node.status
						? statusMeta(node.status.domain, node.status.value)
						: null;
					const Icon = stMeta ? statusIcon(stMeta.icon) : null;
					const borderTone =
						node.toneBorder ??
						(stMeta && stMeta.tone !== "neutral" ? stMeta.tone : undefined);

					const cardButton = (
						<button
							key={node.id}
							type="button"
							{...(node.dataAttr ?? {})}
							onClick={() => onSelectNode?.(selected ? null : targetId)}
							style={{
								left: `${rect.x}px`,
								top: `${rect.y}px`,
								width: `${rect.w}px`,
								height: `${rect.h}px`,
							}}
							className={cn(
								"absolute z-10 flex flex-col justify-between overflow-hidden rounded-lg border border-input bg-secondary px-3 py-2 text-left shadow-xs transition-colors",
								"hover:border-accent focus-visible:ring-2 focus-visible:ring-ring",
								onSelectNode ? "cursor-pointer" : "cursor-default",
								borderTone && TONE_BORDER[borderTone],
								selected && "border-accent ring-2 ring-accent/40",
							)}
						>
							<div className="min-w-0 space-y-0.5">
								<div className="flex items-center justify-between gap-1.5">
									<span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-foreground">
										{node.title}
									</span>
									<div className="flex shrink-0 items-center gap-1">
										{node.secondaryBadge && (
											<Badge
												variant="outline"
												className={cn(
													"h-4 px-1.5 font-mono text-[10px]",
													TONE_BADGE_SOFT[node.secondaryBadge.tone],
												)}
											>
												{node.secondaryBadge.label}
											</Badge>
										)}
										<Badge
											variant="outline"
											className={cn(
												"h-4 px-1.5 font-mono text-[10px]",
												TONE_BADGE_SOFT[node.badgeTone ?? "neutral"],
											)}
										>
											{node.badge}
										</Badge>
									</div>
								</div>

								{(node.subtitle || (stMeta && Icon)) && (
									<div className="flex items-center gap-1.5 truncate text-[10px] text-secondary-foreground">
										{stMeta && Icon && (
											<Icon
												aria-hidden
												className={cn(
													"size-3 shrink-0",
													TONE_TEXT[stMeta.tone],
													stMeta.live && "animate-pulse",
												)}
											/>
										)}
										{node.subtitle && (
											<span className="truncate">{node.subtitle}</span>
										)}
									</div>
								)}
							</div>

							{(node.footer || node.groupTag) && (
								<div className="flex items-center justify-between gap-1.5 border-t border-border/60 pt-1.5 text-[10px] text-muted-foreground">
									<div className="min-w-0 flex-1 truncate">{node.footer}</div>
									{node.groupTag && (
										<Badge
											variant="outline"
											className={cn(
												"h-4 shrink-0 px-1.5 font-mono text-[9px]",
												TONE_BADGE_SOFT.neutral,
											)}
										>
											{node.groupTag}
										</Badge>
									)}
								</div>
							)}
						</button>
					);

					return node.tip ? (
						<Tip key={node.id} content={node.tip}>
							{cardButton}
						</Tip>
					) : (
						cardButton
					);
				})}
			</div>
		</div>
	);
}

const PARALLEL_STEP_PATTERNS = new Set([
	"diverge",
	"parallel-all",
	"parallel-race",
]);
const MERGE_STEP_PATTERNS = new Set(["converge", "merge"]);
const LOOP_STEP_PATTERNS = new Set(["critic-loop", "loop", "repair"]);
const BATCH_STEP_PATTERNS = new Set(["batch", "foreach"]);

function stepContractFooterText(step: StepContract, extra?: string): string {
	const parts: string[] = [];
	if (extra) parts.push(extra);
	if (step.validators && step.validators.length > 0) {
		parts.push(
			`${step.validators.length} ${step.validators.length === 1 ? "validator" : "validators"}`,
		);
	}
	const setKeys = allowedSetKeysOf(step.allowedSets);
	if (setKeys.length > 0) {
		parts.push(
			setKeys.length <= 2
				? setKeys.map((k) => `set:${k}`).join(" · ")
				: `${setKeys.length} allowed sets`,
		);
	}
	if (parts.length === 0) {
		if (step.inputSchema != null || step.outputSchema != null) {
			parts.push("typed I/O schema");
		} else {
			parts.push("step contract");
		}
	}
	return parts.join(" · ");
}

function stepToCardNode(
	step: StepContract,
	opts?: {
		nodeId?: string;
		selectId?: string;
		inheritedAgent?: string;
		footerExtra?: string;
	},
): DagCardNode {
	const nodeId = opts?.nodeId ?? step.id;
	const selectId = opts?.selectId ?? step.id;
	const subtitle =
		step.agent ??
		(opts?.inheritedAgent
			? `via ${opts.inheritedAgent}`
			: step.purpose && step.purpose !== step.id
				? step.purpose
				: undefined);
	const effectiveLlm = Boolean(step.llm || opts?.inheritedAgent);
	const tipParts = [
		`${step.id} (${step.pattern}${effectiveLlm ? " · LLM" : ""})`,
		step.agent
			? `agent: ${step.agent}`
			: opts?.inheritedAgent
				? `agent: ${opts.inheritedAgent}`
				: null,
		step.purpose && step.purpose !== step.id ? step.purpose : null,
	].filter(Boolean);

	return {
		id: nodeId,
		selectId,
		title: step.id,
		badge: step.pattern,
		badgeTone: effectiveLlm ? "info" : "neutral",
		secondaryBadge: effectiveLlm ? { label: "LLM", tone: "info" } : undefined,
		subtitle,
		tip: tipParts.join(" — "),
		dataAttr: { "data-probe-step-node": step.id },
		footer: (
			<span className="tabular-nums">
				{stepContractFooterText(step, opts?.footerExtra)}
			</span>
		),
	};
}

/**
 * Convert a Probe's `StepContract[]` tree into a unified single-canvas DAG where
 * EVERY nested sub-workflow (`diverge`, `converge`/`merge`, `critic-loop`,
 * `batch`/`foreach`, and nested sub-workflows) is rendered inline inside its
 * labeled parent `DagCardGroup` container frame — 1-to-1 with `Workflow steps`.
 */
export function probePipelineToDag(
	steps: readonly StepContract[],
	options?: { parentPattern?: string; parentId?: string },
): {
	nodes: DagCardNode[];
	edges: DagCardEdge[];
	groups: DagCardGroup[];
} {
	const nodes: DagCardNode[] = [];
	const edges: DagCardEdge[] = [];
	const groups: DagCardGroup[] = [];
	const usedNodeIds = new Set<string>();
	const usedGroupIds = new Set<string>();

	const allocNodeId = (rawId: string, scopePrefix?: string): string => {
		if (!usedNodeIds.has(rawId)) {
			usedNodeIds.add(rawId);
			return rawId;
		}
		const candidate = scopePrefix ? `${scopePrefix}::${rawId}` : `${rawId}#2`;
		let unique = candidate;
		let seq = 2;
		while (usedNodeIds.has(unique)) {
			unique = `${candidate}#${seq++}`;
		}
		usedNodeIds.add(unique);
		return unique;
	};

	const allocGroupId = (rawId: string): string => {
		const base = `group:${rawId}`;
		if (!usedGroupIds.has(base)) {
			usedGroupIds.add(base);
			return base;
		}
		let seq = 2;
		while (usedGroupIds.has(`${base}#${seq}`)) seq += 1;
		const unique = `${base}#${seq}`;
		usedGroupIds.add(unique);
		return unique;
	};

	const linkFrontier = (
		sources: readonly string[],
		targets: readonly string[],
	) => {
		for (const from of sources) {
			for (const to of targets) {
				edges.push({
					from,
					to,
					dataAttr: { "data-probe-step-edge": `${from}->${to}` },
				});
			}
		}
	};

	interface ExpandedSpan {
		entries: string[];
		exits: string[];
		memberIds: string[];
		maxNestLevel: number;
	}

	const expandStep = (
		step: StepContract,
		incoming: readonly string[],
		scopePrefix?: string,
		inheritedAgent?: string,
	): ExpandedSpan => {
		const children = step.children ?? [];
		const nextScope = scopePrefix ? `${scopePrefix}::${step.id}` : step.id;

		// 1. Leaf step -> single card
		if (children.length === 0) {
			const nodeId = allocNodeId(step.id, scopePrefix);
			const selectId = nodeId === step.id ? step.id : nextScope;
			nodes.push(
				stepToCardNode(step, {
					nodeId,
					selectId,
					inheritedAgent,
				}),
			);
			linkFrontier(incoming, [nodeId]);
			return {
				entries: [nodeId],
				exits: [nodeId],
				memberIds: [nodeId],
				maxNestLevel: -1,
			};
		}

		// 2. Parallel / divergent composite (`zone-divergent`: parallel branches -> optional `*-result` join)
		if (PARALLEL_STEP_PATTERNS.has(step.pattern) && children.length >= 2) {
			const last = children[children.length - 1];
			const hasResultChild = Boolean(
				last &&
					(last.id === `${step.id}-result` || last.id.endsWith("-result")),
			);
			const branches = hasResultChild ? children.slice(0, -1) : children;

			const branchEntries: string[] = [];
			const branchExits: string[] = [];
			const memberIds: string[] = [];
			let childNestMax = -1;

			for (const branch of branches) {
				const span = expandStep(branch, incoming, nextScope);
				branchEntries.push(...span.entries);
				branchExits.push(...span.exits);
				memberIds.push(...span.memberIds);
				childNestMax = Math.max(childNestMax, span.maxNestLevel);
			}

			let exits = branchExits;
			if (hasResultChild && last) {
				const resSpan = expandStep(last, branchExits, nextScope);
				memberIds.push(...resSpan.memberIds);
				exits = resSpan.exits;
				childNestMax = Math.max(childNestMax, resSpan.maxNestLevel);
			}

			const nestLevel = childNestMax + 1;
			groups.push({
				id: allocGroupId(nextScope),
				selectId: step.id,
				title: step.id,
				badge: step.pattern,
				badgeTone: step.llm ? "info" : "neutral",
				secondaryBadge: step.llm ? { label: "LLM", tone: "info" } : undefined,
				subtitle: `${branches.length} parallel branches`,
				tip: `${step.id} (${step.pattern}) — ${children.length} substeps`,
				memberIds,
				nestLevel,
				dataAttr: { "data-probe-step-group": step.id },
			});

			return {
				entries: branchEntries,
				exits,
				memberIds,
				maxNestLevel: nestLevel,
			};
		}

		// 3. Merge / converge composite (`converge-prepare` pre-steps -> `converge` merge step)
		if (MERGE_STEP_PATTERNS.has(step.pattern)) {
			const seqSpan = expandSequence(children, incoming, nextScope);
			const mergeNodeId = allocNodeId(step.id, scopePrefix);
			const selectId = mergeNodeId === step.id ? step.id : nextScope;
			nodes.push(
				stepToCardNode(step, {
					nodeId: mergeNodeId,
					selectId,
				}),
			);
			linkFrontier(seqSpan.exits, [mergeNodeId]);

			const memberIds = [...seqSpan.memberIds, mergeNodeId];
			const nestLevel = seqSpan.maxNestLevel + 1;
			groups.push({
				id: allocGroupId(nextScope),
				selectId,
				title: step.id,
				badge: "merge",
				badgeTone: "neutral",
				subtitle: `${memberIds.length} steps`,
				tip: `${step.id} (${step.pattern}) — prepare + cluster/merge`,
				memberIds,
				nestLevel,
				dataAttr: { "data-probe-step-group": step.id },
			});

			return {
				entries: seqSpan.entries,
				exits: [mergeNodeId],
				memberIds,
				maxNestLevel: nestLevel,
			};
		}

		// 4. Critic-loop / loop / repair composite (sequential children + `revise` loopback arc)
		if (LOOP_STEP_PATTERNS.has(step.pattern)) {
			const childSpans: ExpandedSpan[] = [];
			let cursor: readonly string[] = incoming;
			const memberIds: string[] = [];
			let childNestMax = -1;

			for (const child of children) {
				const span = expandStep(child, cursor, nextScope);
				childSpans.push(span);
				memberIds.push(...span.memberIds);
				childNestMax = Math.max(childNestMax, span.maxNestLevel);
				cursor = span.exits;
			}

			// Wire loopback arc across the iterative loop body
			const firstChild = children[0];
			const lastChild = children[children.length - 1];
			const hasInitial = Boolean(firstChild?.id.endsWith("-initial"));
			const hasFinalize = Boolean(lastChild?.id.endsWith("-finalize"));
			const bodySpans = childSpans.slice(
				hasInitial ? 1 : 0,
				hasFinalize ? childSpans.length - 1 : childSpans.length,
			);
			if (bodySpans.length >= 1) {
				const loopStart = bodySpans[0]?.entries[0];
				const loopEndList = bodySpans[bodySpans.length - 1]?.exits ?? [];
				const loopEnd = loopEndList[loopEndList.length - 1];
				if (loopStart && loopEnd) {
					edges.push({
						from: loopEnd,
						to: loopStart,
						loopback: true,
						label: bodySpans.length >= 2 ? "revise" : "retry",
						dataAttr: {
							"data-probe-step-edge": `${loopEnd}->${loopStart}`,
						},
					});
				}
			}

			const nestLevel = childNestMax + 1;
			groups.push({
				id: allocGroupId(nextScope),
				selectId: step.id,
				title: step.id,
				badge: step.pattern,
				badgeTone: step.llm ? "info" : "neutral",
				secondaryBadge: step.llm ? { label: "LLM", tone: "info" } : undefined,
				subtitle: `${children.length} steps`,
				tip: `${step.id} (${step.pattern}) — iterative feedback loop`,
				memberIds,
				nestLevel,
				dataAttr: { "data-probe-step-group": step.id },
			});

			return {
				entries: childSpans[0]?.entries ?? [],
				exits: childSpans[childSpans.length - 1]?.exits ?? [],
				memberIds,
				maxNestLevel: nestLevel,
			};
		}

		// 5. Batch / foreach / sub-workflow composite (`extract` -> `extract-item` inside `batch` frame)
		const passAgent =
			BATCH_STEP_PATTERNS.has(step.pattern) && children.length === 1
				? step.agent
				: undefined;
		const seqSpan = expandSequence(children, incoming, nextScope, passAgent);
		const nestLevel = seqSpan.maxNestLevel + 1;
		const isBatch = BATCH_STEP_PATTERNS.has(step.pattern);
		const subtitle = isBatch ? "per-item" : step.agent;

		groups.push({
			id: allocGroupId(nextScope),
			selectId: step.id,
			title: step.id,
			badge: step.pattern,
			badgeTone: step.llm ? "info" : "neutral",
			secondaryBadge: step.llm ? { label: "LLM", tone: "info" } : undefined,
			subtitle,
			tip: `${step.id} (${step.pattern}${step.llm ? " · LLM" : ""})${step.agent ? ` — agent: ${step.agent}` : ""}`,
			memberIds: seqSpan.memberIds,
			nestLevel,
			dataAttr: { "data-probe-step-group": step.id },
		});

		return {
			entries: seqSpan.entries,
			exits: seqSpan.exits,
			memberIds: seqSpan.memberIds,
			maxNestLevel: nestLevel,
		};
	};

	const expandSequence = (
		seqSteps: readonly StepContract[],
		incoming: readonly string[],
		scopePrefix?: string,
		inheritedAgent?: string,
	): ExpandedSpan => {
		let cursor: readonly string[] = incoming;
		let firstEntries: string[] | null = null;
		const memberIds: string[] = [];
		let maxNestLevel = -1;

		for (const s of seqSteps) {
			const span = expandStep(s, cursor, scopePrefix, inheritedAgent);
			if (firstEntries === null) firstEntries = span.entries;
			cursor = span.exits;
			memberIds.push(...span.memberIds);
			maxNestLevel = Math.max(maxNestLevel, span.maxNestLevel);
		}

		return {
			entries: firstEntries ?? [],
			exits: [...cursor],
			memberIds,
			maxNestLevel,
		};
	};

	expandSequence(steps, [], options?.parentId);

	// Also support standalone rendering of a critic-loop's direct children list
	if (
		(options?.parentPattern === "critic-loop" ||
			options?.parentPattern === "loop") &&
		steps.length >= 3 &&
		!edges.some((e) => e.loopback)
	) {
		const first = steps[0];
		const last = steps[steps.length - 1];
		const hasInitial = Boolean(first?.id.endsWith("-initial"));
		const hasFinalize = Boolean(last?.id.endsWith("-finalize"));
		const inner = steps.slice(
			hasInitial ? 1 : 0,
			hasFinalize ? steps.length - 1 : steps.length,
		);
		if (inner.length >= 2) {
			const loopStart = inner[0];
			const loopEnd = inner[inner.length - 1];
			if (loopStart && loopEnd) {
				edges.push({
					from: loopEnd.id,
					to: loopStart.id,
					loopback: true,
					label: "revise",
					dataAttr: {
						"data-probe-step-edge": `${loopEnd.id}->${loopStart.id}`,
					},
				});
			}
		}
	}

	return { nodes, edges, groups };
}
