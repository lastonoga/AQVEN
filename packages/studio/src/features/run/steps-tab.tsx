import {
	type Column,
	DataTable,
	Delta,
	Drawer,
	EmptyState,
	FieldStructure,
	GlossaryTerm,
	JsonViewer,
	KeyValue,
	StateBlock,
	StatusBadge,
	TONE_BADGE_SOFT,
	Tip,
	ToneAlert,
} from "@/components/core";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { useApiMode, useRunAction } from "@/lib/api";
import { fmtDateTime, fmtDuration, fmtNumber, fmtUsd } from "@/lib/format";
import { LazyJsonViewer } from "@/lib/lazy-body";
import { retryClassMeta, statusMeta } from "@/lib/tones";
import { cn } from "@/lib/utils";
import {
	type Attempt,
	type Step,
	type StepRetryTraceEntry,
	type StepToolCallTrace,
	isLazyBodyRef,
} from "@aqven/shared";
import {
	ArrowRight,
	Braces,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	RotateCw,
} from "lucide-react";
/**
 * Run Steps tab (§1.5, R2/R15/R22): StepsTable (NOT a graph — the graph
 * lives on Probe), row → StepDrawer with attempts IMMEDIATELY (R15) and
 * pretty input/output JSON (R2); attempt row → AttemptDrawer (level 2:
 * error alert + raw prompt / raw / parsed + Retry). Func steps honestly
 * show «No LLM attempts».
 * R66 (owner @52): retry-trace — WHY the chain continued: for attempt n>1
 * a card «Retry triggered by attempt n-1» with the PREVIOUS attempt's
 * status/finishReason/error; when a next attempt exists, a card with THIS
 * attempt's outcome that triggered it. Plus a clickable attempt chain.
 * R74: the persisted failure cause is VISIBLE — steps.error in the table
 * and drawer, plus the llm_retry repair chain (step.retryTrace) as
 * structured round cards; ok attempts inside a failed step explicitly say
 * «LLM call ok, schema validation failed after» (no fake contradiction).
 * R76: per-step Replay (control replay) — honest disabled + tooltip from
 * the server-projected replayDisabledReason (nested/foreach, no durable
 * state, not failed); only error/aborted runs carry the replay context.
 */
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { LlmMessageTrace } from "./llm-message-trace";
import {
	type ResolvedStepRow,
	type ResolvedStepsView,
	type StepExecutionEntry,
	type StepExecutionTreeNode,
	type StepTreeNode,
	type StepVirtualGroupTreeNode,
	resolveStepsView,
} from "./step-executions";

export { LlmMessageTrace } from "./llm-message-trace";
export {
	resolveStepsView,
	type ResolvedStepRow,
	type ResolvedStepsView,
	type StepExecutionEntry,
	type StepExecutionTreeNode,
	type StepTreeNode,
	type StepVirtualGroupTreeNode,
} from "./step-executions";

/* ---------- R76: per-step Replay (the server guard projected) ---------- */

/** The replay context a failed run carries (run DTO resume presence =
 *  error/aborted class; the per-step reason drives the disabled state). */
export interface ReplayContext {
	runId: string;
	probeId: string;
}

function ReplayButton({
	step,
	onReplay,
	pending,
	size = "xs",
}: {
	step: Step;
	onReplay: (stepId: string) => void;
	pending: boolean;
	size?: "xs" | "sm";
}) {
	const mode = useApiMode();
	const reason = step.replayDisabledReason;
	const mockTip =
		"Mock mode — replay requires the live API (no run is relaunched in mocks).";
	const disabled = reason != null || pending || mode === "mocks";
	const tip =
		reason ?? (mode === "mocks" ? mockTip : pending ? "Replaying…" : undefined);
	const button = (
		<Button
			size={size}
			variant="outline"
			disabled={disabled}
			onClick={(e) => {
				// Table rows open the drawer on click — the action must not.
				e.stopPropagation();
				onReplay(step.id);
			}}
		>
			<RotateCw aria-hidden /> Replay
		</Button>
	);
	if (!disabled || !tip) return button;
	return (
		<Tip content={tip}>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: focusable tooltip anchor — a disabled button cannot receive focus itself */}
			<span tabIndex={0} className="inline-flex cursor-not-allowed">
				{button}
			</span>
		</Tip>
	);
}

/* ---------- R74: persisted failure cause + repair chain ---------- */

/** Table badges from the persisted retry trace: repair rounds grouped by
 *  class («schema repair ×N»), transport retries as raw class ×N. Unknown
 *  classes render neutral with the raw value — never dropped. */
function repairBadges(trace: StepRetryTraceEntry[] | undefined) {
	if (!trace || trace.length === 0) return null;
	const groups = new Map<string, { cls: string; repair: boolean; n: number }>();
	for (const entry of trace) {
		const key = `${entry.repair ? "repair" : "retry"}:${entry.class}`;
		const group = groups.get(key) ?? {
			cls: entry.class,
			repair: entry.repair,
			n: 0,
		};
		group.n += 1;
		groups.set(key, group);
	}
	return [...groups.entries()].map(([key, group]) => {
		const meta = retryClassMeta(group.cls);
		const tone = group.repair ? meta.tone : "neutral";
		const label = group.repair
			? `${meta.label} ×${group.n}`
			: `${group.cls} ×${group.n}`;
		return (
			<Badge
				key={key}
				variant="outline"
				className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT[tone])}
			>
				{label}
			</Badge>
		);
	});
}

/** One persisted llm_retry event as a structured card: class badge (raw
 *  value), message, validator-issue count and the recorded issue examples
 *  (path/code/message) — never text-in-a-row. */
function RetryRoundCard({ entry }: { entry: StepRetryTraceEntry }) {
	const meta = retryClassMeta(entry.class);
	const issues = entry.issuesTop ?? [];
	const title = entry.repair
		? `Repair round ${entry.round ?? "?"}`
		: `Model retry${entry.attempt != null ? ` ${entry.attempt}` : ""}${
				entry.retryBudget === "until_success"
					? " · until success"
					: entry.maxRetries != null
						? ` of ${entry.maxRetries}`
						: ""
			}`;
	return (
		<FieldStructure
			title={title}
			rows={[
				{
					key: "class",
					value: (
						<Badge
							variant="outline"
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT[meta.tone],
							)}
						>
							{entry.class}
						</Badge>
					),
				},
				...(entry.message ? [{ key: "message", value: entry.message }] : []),
				...(entry.issuesCount != null
					? [
							{
								key: "validator issues",
								value:
									issues.length > 0 && issues.length < entry.issuesCount
										? `${entry.issuesCount} (${issues.length} recorded examples)`
										: String(entry.issuesCount),
							},
						]
					: []),
				{ key: "at", value: fmtDateTime(entry.at) },
			]}
			nested={issues.map((issue, i) => ({
				title: `Issue ${i + 1}`,
				rows: [
					...(issue.path
						? [{ key: "path", value: issue.path, mono: true }]
						: []),
					...(issue.code
						? [{ key: "code", value: issue.code, mono: true }]
						: []),
					...(issue.message ? [{ key: "message", value: issue.message }] : []),
				],
			}))}
		/>
	);
}

/** WHY this step failed / retried — persisted steps.error + the llm_retry
 *  chain. Ok attempts inside a failed step are explicitly reconciled: the
 *  LLM calls succeeded, the failure happened AFTER them (schema repair). */
function StepFailureTrace({ step }: { step: Step }) {
	const trace = step.retryTrace ?? [];
	const repairRounds = trace.filter((entry) => entry.repair);
	const okCalls = step.attempts.filter((a) => a.status === "ok").length;
	const failed = step.status === "error";
	return (
		<div className="space-y-2">
			{step.error && (
				<ToneAlert tone="error" title="Why this step failed">
					<span className="break-words">{step.error}</span>
				</ToneAlert>
			)}
			{failed && okCalls > 0 && (
				<ToneAlert
					tone="info"
					title="LLM calls ok — the failure happened after them"
				>
					{okCalls} of {step.attempts.length} LLM calls returned ok
					{repairRounds.length > 0
						? "; the step failed in output schema validation/repair after the calls."
						: "; the step failed after the calls (see the step error)."}
				</ToneAlert>
			)}
			{trace.length > 0 && (
				<div>
					<div className="mb-1 text-xs font-medium">
						Retry trace ({trace.length})
					</div>
					<div className="space-y-2">
						{trace.map((entry, i) => (
							<RetryRoundCard key={`${entry.at}-${i}`} entry={entry} />
						))}
					</div>
				</div>
			)}
			{failed && repairRounds.length > 0 && (
				<ToneAlert tone="error" title="Repair did not recover the step">
					{repairRounds.length} repair round
					{repairRounds.length === 1 ? " was" : "s were"} journaled; the step
					still ended in error.
				</ToneAlert>
			)}
		</div>
	);
}

export function stepRowKey(step: Step, index: number): string {
	// Loop ids repeat across separate executions; never drop or reconcile them
	// as the same React row (owner live duplicate-key rule).
	return `${step.id}#${index}`;
}

export function getStepRowId(step: Step): string | undefined {
	const direct = (step as { stepRowId?: string }).stepRowId;
	if (typeof direct === "string" && direct.length > 0) return direct;
	for (const candidate of [step.inputJson, step.outputJson]) {
		if (!isLazyBodyRef(candidate)) continue;
		const match = /[?&]row=([^&]+)/.exec(candidate.__blob.href);
		if (match?.[1]) {
			try {
				return decodeURIComponent(match[1]);
			} catch {
				return match[1];
			}
		}
	}
	return undefined;
}

export function sameStepIdentity(
	a: Step | null | undefined,
	b: Step | null | undefined,
): boolean {
	if (!a || !b) return false;
	if (a === b) return true;
	const rowA = getStepRowId(a);
	const rowB = getStepRowId(b);
	if (rowA && rowB) return rowA === rowB;
	return (
		a.id === b.id &&
		(a.iteration == null || b.iteration == null || a.iteration === b.iteration)
	);
}

export function resolveLiveStep(
	steps: readonly Step[],
	target: Step | null,
): Step | null {
	if (!target) return null;
	if (steps.length === 0) return target;
	const flat: Step[] = [];
	const visit = (list: readonly Step[]) => {
		for (const s of list) {
			flat.push(s);
			if (s.children && s.children.length > 0) {
				visit(s.children);
			}
		}
	};
	visit(steps);

	const targetRowId = getStepRowId(target);
	if (targetRowId) {
		const byRowId = flat.find((s) => getStepRowId(s) === targetRowId);
		if (byRowId) return byRowId;
	}
	for (let i = flat.length - 1; i >= 0; i--) {
		const candidate = flat[i];
		if (candidate && sameStepIdentity(candidate, target)) {
			return candidate;
		}
	}
	return target;
}

export function resolveLiveAttempt(
	attempts: readonly Attempt[],
	target: Attempt | null,
): Attempt | null {
	if (!target) return null;
	return (
		attempts.find((a) => a.id === target.id) ??
		attempts.find((a) => a.n === target.n) ??
		target
	);
}

/** Compute safe nesting depth for a flat step row using parent links, guarding against cycles. */
export function computeStepDepth(
	step: Step,
	byId: ReadonlyMap<string, Step>,
): number {
	const visited = new Set<string>([step.id]);
	let depth = 0;
	let current: Step | undefined = step;
	while (current) {
		const parentId = current.parentStepId;
		if (parentId) {
			if (visited.has(parentId)) break;
			depth += 1;
			visited.add(parentId);
			current = byId.get(parentId);
			continue;
		}
		if (current.parentStepRowId) {
			depth += 1;
		}
		break;
	}
	return depth;
}

export type TreeExpandState = {
	isExpanded: (nodeId: string) => boolean;
	toggleExpand: (nodeId: string) => void;
	isPriorExpanded: (nodeId: string) => boolean;
	togglePrior: (nodeId: string) => void;
};

type VisibleTreeRow =
	| {
			kind: "group";
			node: StepVirtualGroupTreeNode;
			depth: number;
			expanded: boolean;
			priorExpanded: boolean;
	  }
	| {
			kind: "step";
			node: StepExecutionTreeNode;
			resolved: ResolvedStepRow;
			depth: number;
			expanded: boolean;
			priorExpanded: boolean;
			showParentLabel: boolean;
			parentLabel?: string;
	  };

function toResolvedRow(node: StepExecutionTreeNode): ResolvedStepRow {
	return {
		step: node.step,
		rawIndex: node.rawIndex,
		executionNumber: node.executionNumber,
		executions: node.executions,
		superseded: node.superseded,
		...(node.checkpointSource
			? { checkpointSource: node.checkpointSource }
			: {}),
	};
}

function flattenVisibleTreeRows(
	roots: readonly StepTreeNode[],
	stepById: ReadonlyMap<string, Step>,
	state: TreeExpandState,
): VisibleTreeRow[] {
	const out: VisibleTreeRow[] = [];

	const visitList = (
		nodes: readonly StepTreeNode[],
		treeDepth: number,
		treeAncestors: ReadonlySet<string>,
	) => {
		// Also support legacy adjacent [child, parent] flat swap when both are leaf roots
		let i = 0;
		while (i < nodes.length) {
			const current = nodes[i] as StepTreeNode;
			const next = nodes[i + 1];
			if (
				treeDepth === 0 &&
				current.kind === "step" &&
				current.children.length === 0 &&
				current.step.parentStepId &&
				next &&
				next.kind === "step" &&
				next.step.id === current.step.parentStepId
			) {
				visitNode(next, treeDepth, treeAncestors);
				const withParent = new Set(treeAncestors);
				withParent.add(next.step.id);
				visitNode(current, treeDepth + 1, withParent);
				i += 2;
				continue;
			}
			visitNode(current, treeDepth, treeAncestors);
			i += 1;
		}
	};

	const visitNode = (
		node: StepTreeNode,
		treeDepth: number,
		treeAncestors: ReadonlySet<string>,
	) => {
		if (node.kind === "group") {
			const expanded =
				node.children.length > 0 && state.isExpanded(node.nodeId);
			const priorExpanded =
				node.priorGroupTrees.length > 0 && state.isPriorExpanded(node.nodeId);
			out.push({
				kind: "group",
				node,
				depth: treeDepth,
				expanded,
				priorExpanded,
			});

			const nextAncestors = new Set(treeAncestors);
			nextAncestors.add(node.parentId);

			if (priorExpanded) {
				for (const priorGroup of node.priorGroupTrees) {
					visitNode(priorGroup, treeDepth + 1, nextAncestors);
				}
			}
			if (expanded) {
				visitList(node.children, treeDepth + 1, nextAncestors);
			}
			return;
		}

		const s = node.step;
		const effectiveDepth =
			treeDepth > 0 ? treeDepth : computeStepDepth(s, stepById);
		const parentLabel = s.parentStepId ?? s.parentStepRowId;
		const showParentLabel = Boolean(
			parentLabel && !(s.parentStepId && treeAncestors.has(s.parentStepId)),
		);
		const expanded = node.children.length > 0 && state.isExpanded(node.nodeId);
		const priorExpanded =
			node.priorTrees.length > 0 && state.isPriorExpanded(node.nodeId);

		out.push({
			kind: "step",
			node,
			resolved: toResolvedRow(node),
			depth: effectiveDepth,
			expanded,
			priorExpanded,
			showParentLabel,
			parentLabel,
		});

		const nextAncestors = new Set(treeAncestors);
		nextAncestors.add(s.id);

		// Inline older superseded runs appear right below the step when toggled open,
		// while their own children stay collapsed until individually expanded!
		if (priorExpanded) {
			for (const priorNode of node.priorTrees) {
				visitNode(priorNode, effectiveDepth + 1, nextAncestors);
			}
		}
		if (expanded) {
			visitList(node.children, effectiveDepth + 1, nextAncestors);
		}
	};

	visitList(roots, 0, new Set());
	return out;
}

function renderGroupStatusRollup(node: StepVirtualGroupTreeNode) {
	if (node.rollup.statusCounts.length === 0) return null;
	return (
		<span className="inline-flex flex-wrap items-center gap-1">
			{node.rollup.statusCounts.map(({ status, count }) => (
				<span key={status} className="inline-flex items-center gap-0.5">
					<StatusBadge domain="step" value={status} size="xs" />
					{node.rollup.statusCounts.length > 1 && (
						<span className="font-mono text-[10px] text-muted-foreground tabular-nums">
							×{count}
						</span>
					)}
				</span>
			))}
		</span>
	);
}

function renderStepTitleCell(
	item: Extract<VisibleTreeRow, { kind: "step" }>,
	state: TreeExpandState,
) {
	const { node, depth, expanded, priorExpanded, showParentLabel, parentLabel } =
		item;
	const s = node.step;
	const showPurpose = Boolean(s.purpose && s.purpose !== s.id);
	const hasChildren = node.children.length > 0;
	const priorCount = node.priorTrees.length;
	const totalExecutions = node.executions.length;
	const descendantCount = node.rollup.descendantStepCount;

	return (
		<div
			className="min-w-44"
			style={
				depth > 0 ? { paddingLeft: `${Math.min(depth, 6) * 14}px` } : undefined
			}
		>
			<div
				className={cn(
					depth > 0 && "border-l pl-2",
					node.superseded ? "border-warning/45" : depth > 0 && "border-border",
				)}
			>
				<div className="flex flex-wrap items-center gap-1.5">
					{hasChildren ? (
						<button
							type="button"
							aria-expanded={expanded}
							aria-label={
								expanded
									? `Collapse ${s.id} (${descendantCount} sub-steps)`
									: `Expand ${s.id} (${descendantCount} sub-steps)`
							}
							data-step-expand={s.id}
							onClick={(e) => {
								e.stopPropagation();
								state.toggleExpand(node.nodeId);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.stopPropagation();
								}
							}}
							className="-ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
						>
							<ChevronRight
								aria-hidden
								className={cn(
									"size-3.5 transition-transform",
									expanded && "rotate-90",
								)}
							/>
						</button>
					) : depth > 0 ? (
						<span
							aria-hidden
							className="font-mono text-[11px] text-muted-foreground"
						>
							↳
						</span>
					) : null}

					{node.superseded && (
						<Badge
							variant="outline"
							data-step-superseded-badge=""
							className={cn(
								"h-4 px-1.5 font-mono text-[10px]",
								TONE_BADGE_SOFT.warning,
							)}
						>
							old #{node.executionNumber}/{totalExecutions}
						</Badge>
					)}

					<span className="font-mono text-xs font-semibold">{s.id}</span>

					{s.iteration != null && (
						<Badge
							variant="outline"
							className="h-4 px-1.5 font-mono text-[10px] text-secondary-foreground"
						>
							iter {s.iteration}
						</Badge>
					)}

					{hasChildren && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								state.toggleExpand(node.nodeId);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.stopPropagation();
								}
							}}
							className="inline-flex h-4 cursor-pointer items-center gap-1 rounded border border-border bg-muted/50 px-1.5 font-mono text-[10px] text-secondary-foreground transition-colors hover:border-accent/50 hover:text-foreground"
						>
							{descendantCount} {descendantCount === 1 ? "step" : "steps"}
						</button>
					)}

					{!node.superseded && node.checkpointSource && (
						<Tip
							content={`Checkpoint restored — sub-steps come from execution #${node.checkpointSource.executionNumber}.`}
						>
							<Badge
								variant="outline"
								data-step-checkpoint-badge={
									node.checkpointSource.executionNumber
								}
								className="h-4 px-1.5 font-mono text-[10px] text-secondary-foreground"
							>
								cached #{node.checkpointSource.executionNumber}
							</Badge>
						</Tip>
					)}

					{!node.superseded && priorCount > 0 && (
						<Tip
							content={`Executed ${totalExecutions} times (showing latest #${node.executionNumber}). Click to ${priorExpanded ? "collapse" : "expand"} ${priorCount} older ${priorCount === 1 ? "run" : "runs"} inline.`}
						>
							<button
								type="button"
								aria-expanded={priorExpanded}
								data-step-exec-badge={`${node.executionNumber}/${totalExecutions}`}
								data-step-prior-toggle={s.id}
								onClick={(e) => {
									e.stopPropagation();
									state.togglePrior(node.nodeId);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.stopPropagation();
									}
								}}
								className={cn(
									"inline-flex h-4 cursor-pointer items-center gap-1 rounded border px-1.5 font-mono text-[10px] transition-colors",
									priorExpanded
										? cn("border-warning/50", TONE_BADGE_SOFT.warning)
										: "border-border bg-card text-muted-foreground hover:border-warning/40 hover:text-foreground",
								)}
							>
								<RotateCw aria-hidden className="size-2.5" />
								{priorCount} older {priorCount === 1 ? "run" : "runs"}
								<ChevronRight
									aria-hidden
									className={cn(
										"size-2.5 transition-transform",
										priorExpanded && "rotate-90",
									)}
								/>
							</button>
						</Tip>
					)}

					{!node.superseded && priorCount === 0 && totalExecutions > 1 && (
						<Tip
							content={`Executed ${totalExecutions} times across parent retries (showing latest #${node.executionNumber}). Click row to compare executions in the drawer.`}
						>
							<Badge
								variant="outline"
								data-step-exec-badge={`${node.executionNumber}/${totalExecutions}`}
								className={cn(
									"h-4 px-1.5 font-mono text-[10px]",
									TONE_BADGE_SOFT.info,
								)}
							>
								exec {node.executionNumber}/{totalExecutions}
							</Badge>
						</Tip>
					)}
				</div>
				{showParentLabel && parentLabel && (
					<div className="font-mono text-[10px] text-muted-foreground">
						parent: {parentLabel}
					</div>
				)}
				{showPurpose && (
					<div className="text-[11px] text-secondary-foreground">
						{s.purpose}
					</div>
				)}
				{/* R74: the persisted failure cause, not a silent red badge. */}
				{s.error && (
					<div className="mt-0.5 break-words text-[11px] text-error">
						{s.error}
					</div>
				)}
			</div>
		</div>
	);
}

function useInternalTreeExpandState(view: ResolvedStepsView): TreeExpandState {
	const [expandOverrides, setExpandOverrides] = useState<Map<string, boolean>>(
		() => new Map(),
	);
	const [priorOverrides, setPriorOverrides] = useState<Map<string, boolean>>(
		() => new Map(),
	);

	const isExpanded = (nodeId: string) => {
		const override = expandOverrides.get(nodeId);
		if (override !== undefined) return override;
		if (!view.allExpandableIds.has(nodeId)) return false;
		return view.defaultExpandedIds.has(nodeId);
	};

	const toggleExpand = (nodeId: string) => {
		const nextVal = !isExpanded(nodeId);
		setExpandOverrides((prev) => {
			const next = new Map(prev);
			next.set(nodeId, nextVal);
			return next;
		});
	};

	const isPriorExpanded = (nodeId: string) =>
		priorOverrides.get(nodeId) ?? false;

	const togglePrior = (nodeId: string) => {
		setPriorOverrides((prev) => {
			const next = new Map(prev);
			next.set(nodeId, !(prev.get(nodeId) ?? false));
			return next;
		});
	};

	return {
		isExpanded,
		toggleExpand,
		isPriorExpanded,
		togglePrior,
	};
}

export function StepsTable({
	steps,
	view,
	treeState,
	onStep,
	replay,
}: {
	steps: Step[];
	/** Optional pre-computed steps tree view. Defaults to `resolveStepsView(steps)`. */
	view?: ResolvedStepsView;
	/** Optional controlled expand/collapse state from `StepsTab` toolbar. */
	treeState?: TreeExpandState;
	onStep: (step: Step, resolved?: ResolvedStepRow) => void;
	/** R76: present only for error/aborted runs (the DTO replay context). */
	replay?: { onReplay: (stepId: string) => void; pending: boolean };
}) {
	const resolvedView = useMemo(
		() => view ?? resolveStepsView(steps),
		[steps, view],
	);
	const internalState = useInternalTreeExpandState(resolvedView);
	const activeState = treeState ?? internalState;

	const stepById = useMemo(() => {
		const map = new Map<string, Step>();
		for (const r of resolvedView.activeRows) {
			map.set(r.step.id, r.step);
		}
		return map;
	}, [resolvedView]);

	const visibleRows = flattenVisibleTreeRows(
		resolvedView.tree,
		stepById,
		activeState,
	);
	const stickyCls =
		"sticky left-0 z-[1] bg-background group-hover/row:bg-muted";

	const columns: {
		key: string;
		label: React.ReactNode;
		termKey?: string;
		num?: boolean;
		renderStep: (node: StepExecutionTreeNode) => React.ReactNode;
		renderGroup?: (node: StepVirtualGroupTreeNode) => React.ReactNode;
	}[] = [
		{
			key: "pattern",
			label: "Pattern",
			renderStep: ({ step: s }) => (
				<span className="inline-flex flex-wrap items-center gap-1">
					<span className="font-mono text-[11px] text-secondary-foreground">
						{s.pattern}
					</span>
					{s.llm && (
						<Badge
							variant="outline"
							className={cn("h-4 px-1.5 text-[10px]", TONE_BADGE_SOFT.info)}
						>
							LLM
						</Badge>
					)}
				</span>
			),
			renderGroup: () => (
				<span className="font-mono text-[11px] text-muted-foreground">
					group
				</span>
			),
		},
		{
			key: "status",
			label: "Status",
			renderStep: ({ step: s }) => (
				<span className="inline-flex flex-wrap items-center gap-1">
					<StatusBadge domain="step" value={s.status} size="xs" />
					{repairBadges(s.retryTrace)}
				</span>
			),
			renderGroup: (g) => renderGroupStatusRollup(g),
		},
		{
			key: "attempts",
			label: "Attempts",
			termKey: "attempts",
			renderStep: (node) => {
				const s = node.step;
				if (s.attempts.length > 0) {
					return (
						<span className="text-xs tabular-nums">{s.attempts.length}</span>
					);
				}
				if (node.children.length > 0 && node.rollup.attemptsCount > 0) {
					return (
						<Tip content="Aggregated LLM calls across sub-steps">
							<span className="text-xs text-secondary-foreground tabular-nums">
								{node.rollup.attemptsCount}{" "}
								<span className="text-[10px] text-muted-foreground">sub</span>
							</span>
						</Tip>
					);
				}
				return (
					<span className="text-xs text-muted-foreground">
						{s.llm ? "0" : "func"}
					</span>
				);
			},
			renderGroup: (g) =>
				g.rollup.attemptsCount > 0 ? (
					<span className="text-xs text-secondary-foreground tabular-nums">
						{g.rollup.attemptsCount}
					</span>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		{
			key: "durationMs",
			label: "Duration",
			termKey: "duration",
			num: true,
			renderStep: ({ step: s }) => fmtDuration(s.durationMs),
			renderGroup: (g) =>
				g.rollup.childrenDurationMs > 0
					? fmtDuration(g.rollup.childrenDurationMs)
					: null,
		},
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			renderStep: (node) => {
				const s = node.step;
				if (
					s.costUsd === 0 &&
					node.children.length > 0 &&
					node.rollup.costUsd > 0
				) {
					return (
						<Tip content="Aggregated LLM cost across sub-steps">
							<span className="text-secondary-foreground">
								{fmtUsd(node.rollup.costUsd)}
							</span>
						</Tip>
					);
				}
				return fmtUsd(s.costUsd);
			},
			renderGroup: (g) =>
				g.rollup.costUsd > 0 ? fmtUsd(g.rollup.costUsd) : null,
		},
		{
			key: "delta",
			label: "Δ in/out",
			termKey: "deltaInOut",
			renderStep: ({ step: s }) =>
				s.deltaInOut ? (
					<span className="inline-flex gap-2">
						<Delta
							value={s.deltaInOut.input}
							tip="items in vs previous done step"
						/>
						<Delta
							value={s.deltaInOut.output}
							tip="items out vs previous done step"
						/>
					</span>
				) : (
					<span className="text-xs text-muted-foreground">—</span>
				),
		},
		// R76: the Replay action column exists ONLY for failed runs — healthy
		// tables keep their exact column set.
		...(replay
			? [
					{
						key: "replay",
						label: "",
						renderStep: (node: StepExecutionTreeNode) =>
							node.superseded ? null : (
								<ReplayButton
									step={node.step}
									onReplay={replay.onReplay}
									pending={replay.pending}
								/>
							),
					},
				]
			: []),
	];

	return (
		<div className="min-w-0">
			<div className="relative overflow-hidden rounded-lg border border-border bg-card">
				<Table className="text-[13px] [&_th]:h-8 [&_th]:text-[11px]">
					<TableHeader>
						<TableRow className="hover:bg-transparent">
							<TableHead
								className={cn(
									"text-xs font-medium text-secondary-foreground",
									stickyCls,
								)}
							>
								Step
							</TableHead>
							{columns.map((col) => (
								<TableHead
									key={col.key}
									className={cn(
										"text-xs font-medium text-secondary-foreground",
										col.num && "text-right",
									)}
								>
									{col.termKey ? (
										<GlossaryTerm termKey={col.termKey}>
											{col.label}
										</GlossaryTerm>
									) : (
										col.label
									)}
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{visibleRows.map((item) => {
							if (item.kind === "group") {
								const g = item.node;
								const count = g.rollup.descendantStepCount;
								const priorCount = g.priorGroupTrees.length;
								return (
									<TableRow
										key={g.nodeId}
										data-step-group={g.parentId}
										data-step-superseded={g.superseded ? "true" : undefined}
										aria-expanded={item.expanded}
										className={cn(
											"cursor-pointer bg-muted/30 hover:bg-muted/55",
											g.superseded && "bg-warning/5 opacity-80",
										)}
										onClick={() => activeState.toggleExpand(g.nodeId)}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												activeState.toggleExpand(g.nodeId);
											}
										}}
										tabIndex={0}
									>
										<TableCell className="px-2.5 py-1.5 align-middle whitespace-normal">
											<div
												className="flex flex-wrap items-center gap-1.5"
												style={
													item.depth > 0
														? {
																paddingLeft: `${Math.min(item.depth, 6) * 14}px`,
															}
														: undefined
												}
											>
												<ChevronRight
													aria-hidden
													className={cn(
														"size-3.5 shrink-0 text-muted-foreground transition-transform",
														item.expanded && "rotate-90",
													)}
												/>
												{g.superseded && (
													<Badge
														variant="outline"
														data-step-superseded-badge=""
														className={cn(
															"h-4 px-1.5 font-mono text-[10px]",
															TONE_BADGE_SOFT.warning,
														)}
													>
														old #{g.executionNumber}/{g.totalExecutions}
													</Badge>
												)}
												<span className="font-mono text-xs font-semibold text-foreground">
													{g.parentId}
												</span>
												<Badge
													variant="outline"
													className="h-4 px-1.5 text-[10px] text-secondary-foreground"
												>
													{count} {count === 1 ? "step" : "steps"}
												</Badge>
												{!g.superseded && priorCount > 0 && (
													<button
														type="button"
														aria-expanded={item.priorExpanded}
														data-step-prior-toggle={g.parentId}
														onClick={(e) => {
															e.stopPropagation();
															activeState.togglePrior(g.nodeId);
														}}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.stopPropagation();
															}
														}}
														className={cn(
															"inline-flex h-4 cursor-pointer items-center gap-1 rounded border px-1.5 font-mono text-[10px] transition-colors",
															item.priorExpanded
																? cn(
																		"border-warning/50",
																		TONE_BADGE_SOFT.warning,
																	)
																: "border-border bg-card text-muted-foreground hover:border-warning/40 hover:text-foreground",
														)}
													>
														<RotateCw aria-hidden className="size-2.5" />
														{priorCount} older{" "}
														{priorCount === 1 ? "run" : "runs"}
														<ChevronRight
															aria-hidden
															className={cn(
																"size-2.5 transition-transform",
																item.priorExpanded && "rotate-90",
															)}
														/>
													</button>
												)}
											</div>
										</TableCell>
										{columns.map((col) => {
											const raw = col.renderGroup ? col.renderGroup(g) : null;
											const empty = raw == null || raw === "";
											return (
												<TableCell
													key={col.key}
													className={cn(
														"px-2.5 py-1.5 align-middle whitespace-normal",
														col.num && "text-right tabular-nums",
													)}
												>
													{empty ? (
														<span className="text-muted-foreground">—</span>
													) : (
														raw
													)}
												</TableCell>
											);
										})}
									</TableRow>
								);
							}

							const s = item.node.step;
							const isSuperseded = item.node.superseded;
							return (
								<TableRow
									key={item.node.nodeId}
									data-step-superseded={isSuperseded ? "true" : undefined}
									className={cn(
										"group/row cursor-pointer",
										isSuperseded && "bg-warning/4 opacity-80",
									)}
									onClick={() => onStep(s, item.resolved)}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											onStep(s, item.resolved);
										}
									}}
									tabIndex={0}
									aria-label="Open details"
								>
									<TableCell
										className={cn(
											"px-2.5 py-1 align-top whitespace-normal",
											stickyCls,
											isSuperseded && "bg-card/95",
										)}
									>
										{renderStepTitleCell(item, activeState)}
									</TableCell>
									{columns.map((col) => {
										const raw = col.renderStep(item.node);
										const empty = raw == null || raw === "";
										return (
											<TableCell
												key={col.key}
												className={cn(
													"px-2.5 py-1 align-top whitespace-normal",
													col.num && "text-right tabular-nums",
												)}
											>
												{empty ? (
													<span className="text-muted-foreground">—</span>
												) : (
													raw
												)}
											</TableCell>
										);
									})}
								</TableRow>
							);
						})}
					</TableBody>
				</Table>
			</div>
		</div>
	);
}

/** Outcome rows of an attempt that TRIGGERED a retry (persisted data only:
 *  status / finishReason / error.code / error.message — owner @52). */
function retryCauseRows(a: Attempt) {
	return [
		{
			key: "status",
			value: <StatusBadge domain="attempt" value={a.status} size="xs" />,
		},
		{
			key: "finish reason",
			value: a.finishReason || "—",
			mono: true,
		},
		...(a.error
			? [
					{ key: "error code", value: a.error.code, mono: true },
					{ key: "error message", value: a.error.message },
				]
			: []),
	];
}

/** Format an attempt error alert title: prepend "HTTP " only for numeric status codes. */
export function formatAttemptErrorTitle(
	error: NonNullable<Attempt["error"]>,
): string {
	const prefix = /^\d+$/.test(error.code) ? `HTTP ${error.code}` : error.code;
	return `${prefix} — ${error.message}`;
}

/** Pick the latest attempt (highest launch index `n`, breaking ties by array order). */
export function pickLatestAttempt(attempts: Attempt[]): Attempt | null {
	if (attempts.length === 0) return null;
	let latest = attempts[attempts.length - 1] as Attempt;
	for (const a of attempts) {
		if (a.n > latest.n) latest = a;
	}
	return latest;
}

function AttemptMetricsGrid({ attempt }: { attempt: Attempt }) {
	return (
		<div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
			<KeyValue>
				Cost:{" "}
				<b className="text-foreground tabular-nums">
					{fmtUsd(attempt.costUsd)}
				</b>
			</KeyValue>
			<KeyValue>
				Duration:{" "}
				<b className="text-foreground tabular-nums">
					{fmtDuration(attempt.durationMs)}
				</b>
			</KeyValue>
			<KeyValue>
				Tokens in:{" "}
				<b className="text-foreground tabular-nums">
					{fmtNumber(attempt.tokensIn)}
				</b>
			</KeyValue>
			<KeyValue>
				Tokens out:{" "}
				<b className="text-foreground tabular-nums">
					{fmtNumber(attempt.tokensOut)}
				</b>
			</KeyValue>
		</div>
	);
}

function AttemptErrorBlock({ attempt }: { attempt: Attempt }) {
	if (!attempt.error) return null;
	return (
		<ToneAlert tone="error" title={formatAttemptErrorTitle(attempt.error)}>
			{attempt.error.responseBody != null && (
				<JsonViewer
					data={attempt.error.responseBody}
					title="response body"
					defaultOpen
					className="mt-2"
				/>
			)}
		</ToneAlert>
	);
}

function RawDebugPayloads({ attempt }: { attempt: Attempt }) {
	const [open, setOpen] = useState(false);
	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="overflow-hidden rounded-lg border border-border bg-background"
		>
			<div className="flex items-center gap-2 bg-card px-3 py-1.5">
				<CollapsibleTrigger className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
					<ChevronRight
						aria-hidden
						className={cn(
							"size-3.5 shrink-0 text-muted-foreground transition-transform",
							open && "rotate-90",
						)}
					/>
					<Braces aria-hidden className="size-3.5 shrink-0" />
					<span className="truncate font-medium">Raw debug payloads</span>
					<span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
						prompt · raw · parsed
					</span>
				</CollapsibleTrigger>
			</div>
			<CollapsibleContent>
				<div className="space-y-2 border-t border-border p-2.5">
					<LazyJsonViewer
						data={attempt.promptJson}
						title="Raw prompt"
						defaultOpen={false}
					/>
					<LazyJsonViewer
						data={attempt.rawJson}
						title="Raw response"
						defaultOpen={false}
					/>
					<LazyJsonViewer
						data={attempt.parsedJson}
						title="Parsed output"
						defaultOpen={false}
					/>
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

function AttemptIoBlocks({
	attempt,
	openBodies = true,
	openMessages = openBodies,
	showRawDebug = false,
}: {
	attempt: Attempt;
	openBodies?: boolean;
	openMessages?: boolean;
	showRawDebug?: boolean;
}) {
	if (attempt.modelMessages != null) {
		return (
			<>
				<LlmMessageTrace
					data={attempt.modelMessages}
					output={attempt.parsedJson}
					rawOutput={attempt.rawJson}
					defaultOpen={openMessages}
				/>
				{showRawDebug && <RawDebugPayloads attempt={attempt} />}
			</>
		);
	}
	return (
		<>
			<LlmMessageTrace
				data={attempt.modelMessages}
				defaultOpen={openMessages}
			/>
			<LazyJsonViewer
				data={attempt.promptJson}
				title="Raw prompt"
				defaultOpen={openBodies}
			/>
			<LazyJsonViewer
				data={attempt.rawJson}
				title="Raw response"
				defaultOpen={openBodies}
			/>
			<LazyJsonViewer
				data={attempt.parsedJson}
				title="Parsed output"
				defaultOpen={openBodies}
			/>
		</>
	);
}

export function AttemptDetails({
	attempt,
	attempts,
	step,
	onPick,
}: {
	attempt: Attempt;
	/** The step's full attempt chain (order = launch order). */
	attempts: Attempt[];
	/** Owning step — its persisted error/retry trace explain ok attempts
	 *  inside a failed step (R74). */
	step: Step | null;
	onPick: (a: Attempt) => void;
}) {
	const mode = useApiMode();
	const idx = attempts.findIndex((a) => a.id === attempt.id);
	const prev = idx > 0 ? attempts[idx - 1] : null;
	const next = idx >= 0 && idx < attempts.length - 1 ? attempts[idx + 1] : null;
	/* A retry cause is a FAILED outcome (error/retried — tone from the enum
	   meta, data-first). Foreach batch steps have many ok attempts: they are
	   items, not retries — no causal card is invented for them. */
	const failed = (a: Attempt) => {
		const tone = statusMeta("attempt", a.status).tone;
		return tone === "error" || tone === "warning";
	};
	const prevCause = prev && failed(prev) ? prev : null;
	const nextCause = next && failed(attempt) ? next : null;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<StatusBadge domain="attempt" value={attempt.status} />
				{attempt.agentName && (
					<KeyValue>
						agent:{" "}
						<Badge
							variant="outline"
							className="h-5 px-1.5 font-mono text-[11px] text-foreground"
						>
							{attempt.agentName}
						</Badge>
					</KeyValue>
				)}
				<KeyValue>
					model:{" "}
					<b className="font-mono text-[11px] text-foreground">
						{attempt.model}
					</b>
				</KeyValue>
				{attempt.providerObserved && (
					<KeyValue>
						provider:{" "}
						<b className="font-mono text-[11px] text-foreground">
							{attempt.providerObserved}
						</b>
					</KeyValue>
				)}
				<KeyValue>
					finish: <b className="text-foreground">{attempt.finishReason}</b>
				</KeyValue>
			</div>
			{/* R66: the chain is visible and navigable (1 error → 2 ok). */}
			{attempts.length > 1 && (
				<div>
					<div className="mb-1 text-xs font-medium">Attempt chain</div>
					<div className="flex flex-wrap items-center gap-1">
						{attempts.map((a, i) => (
							<span key={a.id} className="inline-flex items-center gap-1">
								{i > 0 && (
									<ArrowRight
										className="size-3 text-muted-foreground"
										aria-hidden
									/>
								)}
								<Button
									size="xs"
									variant={a.id === attempt.id ? "default" : "outline"}
									aria-current={a.id === attempt.id ? "true" : undefined}
									onClick={() => onPick(a)}
								>
									#{a.n}
									<StatusBadge domain="attempt" value={a.status} size="xs" />
								</Button>
							</span>
						))}
					</div>
				</div>
			)}
			{/* R74: step-level cause — an ok attempt inside a failed step is
			    not a contradiction: the LLM call succeeded, schema repair
			    failed after it. The chain below explains the retries. */}
			{step && (step.error || step.retryTrace) && (
				<StepFailureTrace step={step} />
			)}
			{/* R66: WHY this attempt exists — the previous attempt's outcome. */}
			{prevCause && (
				<FieldStructure
					title={`Retry triggered by attempt #${prevCause.n}`}
					rows={retryCauseRows(prevCause)}
				/>
			)}
			{/* R66: WHY the chain continued — this attempt's outcome. */}
			{nextCause && (
				<FieldStructure
					title={`Next attempt (#${nextCause.n}) triggered by`}
					rows={retryCauseRows(attempt)}
				/>
			)}
			<AttemptErrorBlock attempt={attempt} />
			<AttemptMetricsGrid attempt={attempt} />
			<AttemptIoBlocks
				attempt={attempt}
				openBodies={false}
				openMessages
				showRawDebug
			/>
			<Button
				size="sm"
				variant="outline"
				disabled
				title={
					mode === "mocks"
						? "Mock mode — retry launches a real LLM call; the API is pending."
						: "Retry API pending (backend gap #14) — no attempt is relaunched."
				}
			>
				<RotateCw aria-hidden /> Retry attempt
			</Button>
		</>
	);
}

function AttemptDrawer({
	attempt,
	attempts,
	step,
	onPick,
	open,
	onOpenChange,
}: {
	attempt: Attempt | null;
	/** The step's full attempt chain (order = launch order). */
	attempts: Attempt[];
	/** Owning step — its persisted error/retry trace explain ok attempts
	 *  inside a failed step (R74). */
	step: Step | null;
	onPick: (a: Attempt) => void;
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	return (
		<Drawer
			open={open}
			onOpenChange={onOpenChange}
			level={2}
			title={attempt ? `Attempt #${attempt.n}` : "Attempt"}
			description="Model message history, raw bodies and structured output"
		>
			{attempt && (
				<AttemptDetails
					key={attempt.id}
					attempt={attempt}
					attempts={attempts}
					step={step}
					onPick={onPick}
				/>
			)}
		</Drawer>
	);
}

/** Build the StepDrawer attempt table columns; includes Agent / Provider only when observed on at least one attempt. */
export function buildAttemptColumns(attempts: Attempt[]): Column<Attempt>[] {
	const hasAgentName = attempts.some((a) => Boolean(a.agentName));
	const hasObservedProvider = attempts.some((a) => Boolean(a.providerObserved));
	return [
		{ key: "n", label: "#", num: true },
		{
			key: "status",
			label: "Status",
			render: (a) => (
				<StatusBadge domain="attempt" value={a.status} size="xs" />
			),
		},
		...(hasAgentName
			? [
					{
						key: "agentName",
						label: "Agent",
						render: (a: Attempt) =>
							a.agentName ? (
								<span className="font-mono text-[11px]">{a.agentName}</span>
							) : (
								<span className="text-xs text-muted-foreground">—</span>
							),
					} satisfies Column<Attempt>,
				]
			: []),
		{
			key: "model",
			label: "Model",
			render: (a) => <span className="font-mono text-[11px]">{a.model}</span>,
		},
		...(hasObservedProvider
			? [
					{
						key: "providerObserved",
						label: "Provider",
						render: (a: Attempt) =>
							a.providerObserved ? (
								<span className="font-mono text-[11px]">
									{a.providerObserved}
								</span>
							) : (
								<span className="text-xs text-muted-foreground">—</span>
							),
					} satisfies Column<Attempt>,
				]
			: []),
		{
			key: "costUsd",
			label: "Cost",
			termKey: "cost",
			num: true,
			render: (a) => fmtUsd(a.costUsd),
		},
		{
			key: "durationMs",
			label: "Duration",
			termKey: "duration",
			num: true,
			render: (a) => fmtDuration(a.durationMs),
		},
		{
			key: "tokens",
			label: "Tokens",
			render: (a) => (
				<span className="tabular-nums text-xs">
					{fmtNumber(a.tokensIn)}→{fmtNumber(a.tokensOut)}
				</span>
			),
		},
		{
			key: "finishReason",
			label: "Finish",
			render: (a) => (
				<Badge variant="outline" className="h-5 px-2 font-mono text-[11px]">
					{a.finishReason}
				</Badge>
			),
		},
	];
}

function StepToolCallsSection({
	toolCalls,
}: {
	toolCalls: StepToolCallTrace[];
}) {
	return (
		<section
			data-step-tool-calls
			aria-label={`Tool calls (${toolCalls.length})`}
			className="space-y-2 border-t border-border pt-3"
		>
			<div className="text-xs font-medium">Tool calls ({toolCalls.length})</div>
			<div className="space-y-2">
				{toolCalls.map((tc, index) => (
					<div
						key={`${tc.toolCallId}-${index}`}
						className="space-y-1.5 rounded-lg border border-border bg-background p-2.5"
					>
						<div className="flex flex-wrap items-center gap-2">
							<StatusBadge domain="attempt" value={tc.status} size="xs" />
							<span className="font-mono text-xs font-semibold text-foreground">
								{tc.toolName}
							</span>
							{tc.agentName && (
								<Badge
									variant="outline"
									className="h-4 px-1.5 font-mono text-[10px] text-secondary-foreground"
								>
									{tc.agentName}
								</Badge>
							)}
							<span className="font-mono text-[11px] text-muted-foreground">
								{tc.toolCallId}
							</span>
							{tc.durationMs != null && (
								<span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
									{fmtDuration(tc.durationMs)}
								</span>
							)}
						</div>
						{tc.error && (
							<div className="break-words text-xs text-error">{tc.error}</div>
						)}
						{tc.inputPreview !== undefined && (
							<JsonViewer
								data={tc.inputPreview}
								title="Input preview"
								defaultOpen={false}
							/>
						)}
						{tc.outputPreview !== undefined && (
							<JsonViewer
								data={tc.outputPreview}
								title="Output preview"
								defaultOpen={false}
							/>
						)}
					</div>
				))}
			</div>
		</section>
	);
}

function findMatchingExecution(
	executions: readonly StepExecutionEntry[],
	step: Step | null,
): StepExecutionEntry | undefined {
	if (!step || executions.length === 0) return undefined;
	const exact = executions.find((e) => e.step === step);
	if (exact) return exact;
	const rowId = getStepRowId(step);
	if (rowId) {
		const byRowId = executions.find((e) => getStepRowId(e.step) === rowId);
		if (byRowId) return byRowId;
	}
	for (let i = executions.length - 1; i >= 0; i--) {
		const candidate = executions[i];
		if (candidate && sameStepIdentity(candidate.step, step)) {
			return candidate;
		}
	}
	return undefined;
}

export function StepDetails({
	step,
	executions,
	selectedExecutionNumber,
	onSelectExecution,
	onSelectAttempt,
	replay,
}: {
	step: Step;
	/** Chronological executions of this logical step across run retries/resumes. */
	executions?: StepExecutionEntry[];
	/** Optional controlled 1-based execution number (`1..executions.length`). */
	selectedExecutionNumber?: number;
	onSelectExecution?: (entry: StepExecutionEntry) => void;
	onSelectAttempt: (a: Attempt) => void;
	/** R76: present only for error/aborted runs (the DTO replay context). */
	replay?: { onReplay: (stepId: string) => void; pending: boolean };
}) {
	const hasHistory = Boolean(executions && executions.length > 1);
	const matchedInitialNumber = useMemo(() => {
		if (!executions || executions.length === 0) return 1;
		const matched = findMatchingExecution(executions, step);
		return (
			matched?.executionNumber ??
			executions[executions.length - 1]?.executionNumber ??
			1
		);
	}, [executions, step]);
	const [internalSelection, setInternalSelection] = useState<{
		forStep: Step;
		execNumber: number;
	} | null>(null);
	const internalExecNumber = sameStepIdentity(internalSelection?.forStep, step)
		? internalSelection?.execNumber
		: matchedInitialNumber;

	const activeExecNumber = selectedExecutionNumber ?? internalExecNumber;
	const activeEntry =
		hasHistory && executions
			? (executions.find((e) => e.executionNumber === activeExecNumber) ??
				executions[executions.length - 1])
			: undefined;
	const inspectedStep = activeEntry ? activeEntry.step : step;
	const isLatestExecution =
		!activeEntry ||
		!executions ||
		activeEntry.executionNumber === executions.length;

	const pickExecution = (entry: StepExecutionEntry) => {
		if (selectedExecutionNumber === undefined) {
			setInternalSelection({
				forStep: step,
				execNumber: entry.executionNumber,
			});
		}
		onSelectExecution?.(entry);
	};

	const attemptColumns = buildAttemptColumns(inspectedStep.attempts);
	const latestAttempt = pickLatestAttempt(inspectedStep.attempts);
	return (
		<>
			{hasHistory && executions && activeEntry && (
				<section
					data-step-executions={executions.length}
					aria-label={`Execution history (${executions.length})`}
					className="space-y-2 rounded-lg border border-border bg-card/60 p-2.5"
				>
					<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
						<span className="font-medium text-foreground">
							Execution history ({executions.length})
						</span>
						<span className="text-[11px] text-muted-foreground">
							Showing #{activeEntry.executionNumber} of {executions.length}
							{isLatestExecution ? " (latest)" : " (superseded)"}
						</span>
					</div>
					<div className="flex flex-wrap items-center gap-1">
						{executions.map((entry, idx) => {
							const active =
								entry.executionNumber === activeEntry.executionNumber;
							const isLatest = idx === executions.length - 1;
							return (
								<span
									key={`${entry.rawIndex}-${entry.executionNumber}`}
									className="inline-flex items-center gap-1"
								>
									{idx > 0 && (
										<ArrowRight
											className="size-3 text-muted-foreground"
											aria-hidden
										/>
									)}
									<Button
										size="xs"
										variant={active ? "default" : "outline"}
										aria-current={active ? "true" : undefined}
										onClick={() => pickExecution(entry)}
									>
										#{entry.executionNumber}
										{isLatest ? " latest" : ""}
										<StatusBadge
											domain="step"
											value={entry.step.status}
											size="xs"
										/>
										<span className="font-mono text-[10px] opacity-80 tabular-nums">
											{fmtDuration(entry.step.durationMs)}
										</span>
									</Button>
								</span>
							);
						})}
					</div>
					{!isLatestExecution && (
						<div className="text-[11px] text-muted-foreground">
							Viewing superseded execution #{activeEntry.executionNumber} of{" "}
							{executions.length} — a later retry or resume replaced this pass.
						</div>
					)}
				</section>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<StatusBadge domain="step" value={inspectedStep.status} />
				<KeyValue>{inspectedStep.purpose}</KeyValue>
				{replay && isLatestExecution && (
					<ReplayButton
						step={inspectedStep}
						onReplay={replay.onReplay}
						pending={replay.pending}
						size="sm"
					/>
				)}
			</div>
			{/* R74: the persisted failure cause + repair chain, before the
			    evidence tables (decision-first). */}
			{(inspectedStep.error || inspectedStep.retryTrace) && (
				<StepFailureTrace step={inspectedStep} />
			)}
			{/* attempts IMMEDIATELY (R15) */}
			{inspectedStep.attempts.length > 0 ? (
				<div>
					<div className="mb-1.5 text-xs font-medium">
						LLM attempts ({inspectedStep.attempts.length})
					</div>
					<DataTable
						columns={attemptColumns}
						rows={inspectedStep.attempts}
						rowKey={(a) => a.id}
						size="sm"
						onRowClick={onSelectAttempt}
					/>
				</div>
			) : inspectedStep.llm ? (
				<StateBlock
					kind="empty"
					title="No attempts yet"
					hint="The step has not made an LLM call (running or skipped)."
				/>
			) : (
				<EmptyState
					title="No LLM attempts"
					hint="This is a functional step — it runs deterministic code, not model calls."
				/>
			)}
			{inspectedStep.toolCalls && inspectedStep.toolCalls.length > 0 && (
				<StepToolCallsSection toolCalls={inspectedStep.toolCalls} />
			)}
			{latestAttempt && (
				<section
					data-latest-attempt={latestAttempt.id}
					aria-label={`Latest attempt #${latestAttempt.n}`}
					className="space-y-3 border-t border-border pt-3"
				>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-xs font-medium">
								Latest attempt (#{latestAttempt.n})
							</span>
							<StatusBadge
								domain="attempt"
								value={latestAttempt.status}
								size="xs"
							/>
							{latestAttempt.agentName && (
								<KeyValue>
									agent:{" "}
									<b className="font-mono text-[11px] text-foreground">
										{latestAttempt.agentName}
									</b>
								</KeyValue>
							)}
							<KeyValue>
								model:{" "}
								<b className="font-mono text-[11px] text-foreground">
									{latestAttempt.model}
								</b>
							</KeyValue>
							{latestAttempt.providerObserved && (
								<KeyValue>
									provider:{" "}
									<b className="font-mono text-[11px] text-foreground">
										{latestAttempt.providerObserved}
									</b>
								</KeyValue>
							)}
							<KeyValue>
								finish:{" "}
								<b className="text-foreground">{latestAttempt.finishReason}</b>
							</KeyValue>
						</div>
						<Button
							size="xs"
							variant="outline"
							onClick={() => onSelectAttempt(latestAttempt)}
						>
							Open attempt #{latestAttempt.n}
						</Button>
					</div>
					<AttemptErrorBlock attempt={latestAttempt} />
					<AttemptMetricsGrid attempt={latestAttempt} />
					<AttemptIoBlocks attempt={latestAttempt} openBodies={false} />
				</section>
			)}
			<section
				aria-label="Step I/O"
				className="space-y-2 border-t border-border pt-3"
			>
				<div className="text-xs font-medium">Step I/O</div>
				<LazyJsonViewer
					data={inspectedStep.inputJson}
					title="input_json"
					defaultOpen={false}
				/>
				<LazyJsonViewer
					data={inspectedStep.outputJson}
					title="output_json"
					defaultOpen={false}
				/>
			</section>
		</>
	);
}

export function StepDrawer({
	step,
	executions,
	initialExecutionNumber,
	open,
	onOpenChange,
	replay,
}: {
	step: Step | null;
	executions?: StepExecutionEntry[];
	initialExecutionNumber?: number;
	open: boolean;
	onOpenChange: (o: boolean) => void;
	/** R76: present only for error/aborted runs (the DTO replay context). */
	replay?: { onReplay: (stepId: string) => void; pending: boolean };
}) {
	const [execOverride, setExecOverride] = useState<{
		forStep: Step | null;
		initialExecutionNumber: number | undefined;
		execNumber: number;
	} | null>(null);
	const execNum =
		execOverride &&
		sameStepIdentity(execOverride.forStep, step) &&
		execOverride.initialExecutionNumber === initialExecutionNumber
			? execOverride.execNumber
			: initialExecutionNumber;

	const activeExecEntry =
		executions && executions.length > 0
			? (executions.find((e) => e.executionNumber === execNum) ??
				findMatchingExecution(executions, step) ??
				executions[executions.length - 1])
			: undefined;
	const activeStep = activeExecEntry ? activeExecEntry.step : step;

	const [attemptState, setAttemptState] = useState<{
		forStep: Step | null;
		attempt: Attempt | null;
	}>({ forStep: null, attempt: null });
	const attempt = sameStepIdentity(attemptState.forStep, activeStep)
		? resolveLiveAttempt(activeStep?.attempts ?? [], attemptState.attempt)
		: null;
	const selectAttempt = (picked: Attempt | null) => {
		setAttemptState({ forStep: activeStep, attempt: picked });
	};

	return (
		<>
			<Drawer
				open={open}
				onOpenChange={onOpenChange}
				title={activeStep ? `Step: ${activeStep.id}` : "Step"}
				description="Run step data: attempts, input/output and latest model messages"
			>
				{activeStep && (
					<StepDetails
						step={activeStep}
						executions={executions}
						selectedExecutionNumber={activeExecEntry?.executionNumber}
						onSelectExecution={(entry) => {
							setExecOverride({
								forStep: step,
								initialExecutionNumber,
								execNumber: entry.executionNumber,
							});
							setAttemptState({ forStep: entry.step, attempt: null });
						}}
						onSelectAttempt={selectAttempt}
						replay={replay}
					/>
				)}
			</Drawer>
			<AttemptDrawer
				attempt={attempt}
				attempts={activeStep?.attempts ?? []}
				step={activeStep}
				onPick={selectAttempt}
				open={attempt != null}
				onOpenChange={(o) => !o && selectAttempt(null)}
			/>
		</>
	);
}

export function StepsTab({
	steps,
	view,
	replay,
}: {
	steps: Step[];
	/** Optional pre-computed steps view from `RunScreen` (avoids recomputing). */
	view?: ResolvedStepsView;
	/** R76: the run-level replay context (error/aborted runs only). */
	replay?: ReplayContext;
}) {
	const resolvedView = useMemo(
		() => view ?? resolveStepsView(steps),
		[steps, view],
	);
	const [expandMode, setExpandMode] = useState<"default" | "all" | "none">(
		"default",
	);
	const [expandOverrides, setExpandOverrides] = useState<Map<string, boolean>>(
		() => new Map(),
	);
	const [priorMode, setPriorMode] = useState<"collapsed" | "expanded">(
		"collapsed",
	);
	const [priorOverrides, setPriorOverrides] = useState<Map<string, boolean>>(
		() => new Map(),
	);

	const isExpanded = (nodeId: string) => {
		const override = expandOverrides.get(nodeId);
		if (override !== undefined) return override;
		// Superseded nodes' children always start collapsed unless explicitly expanded
		// or "Expand all" is active while viewing older runs.
		if (!resolvedView.allExpandableIds.has(nodeId)) {
			return false;
		}
		if (expandMode === "all") return true;
		if (expandMode === "none") return false;
		return resolvedView.defaultExpandedIds.has(nodeId);
	};

	const toggleExpand = (nodeId: string) => {
		const nextVal = !isExpanded(nodeId);
		setExpandOverrides((prev) => {
			const next = new Map(prev);
			next.set(nodeId, nextVal);
			return next;
		});
	};

	const isPriorExpanded = (nodeId: string) => {
		const override = priorOverrides.get(nodeId);
		if (override !== undefined) return override;
		return priorMode === "expanded";
	};

	const togglePrior = (nodeId: string) => {
		const nextVal = !isPriorExpanded(nodeId);
		setPriorOverrides((prev) => {
			const next = new Map(prev);
			next.set(nodeId, nextVal);
			return next;
		});
	};

	const anyPriorOpen = [...resolvedView.allPriorHolderIds].some((id) =>
		isPriorExpanded(id),
	);

	const treeState: TreeExpandState = {
		isExpanded,
		toggleExpand,
		isPriorExpanded,
		togglePrior,
	};

	const [selected, setSelected] = useState<{
		step: Step;
		row?: ResolvedStepRow;
	} | null>(null);
	const liveSelectedRow = useMemo(() => {
		if (!selected) return undefined;
		const targetRowId = getStepRowId(selected.step);
		if (targetRowId) {
			const byRowId = resolvedView.allRows.find(
				(r) => getStepRowId(r.step) === targetRowId,
			);
			if (byRowId) return byRowId;
		}
		if (selected.row?.superseded) {
			const bySupersededExec =
				resolvedView.allRows.find(
					(r) =>
						r.rawIndex === selected.row?.rawIndex &&
						r.step.id === selected.step.id,
				) ??
				resolvedView.allRows.find(
					(r) =>
						r.step.id === selected.step.id &&
						r.executionNumber === selected.row?.executionNumber,
				);
			if (bySupersededExec) return bySupersededExec;
		}
		return resolvedView.activeRows.find((r) =>
			sameStepIdentity(r.step, selected.step),
		);
	}, [resolvedView, selected]);
	const liveActiveStep = useMemo(
		() =>
			liveSelectedRow?.step ?? resolveLiveStep(steps, selected?.step ?? null),
		[liveSelectedRow, steps, selected],
	);
	const { pending, error, act } = useRunAction();
	const [launched, setLaunched] = useState(false);
	const replayControls = replay
		? {
				onReplay: (stepId: string) => {
					void act(replay.runId, "replay", { stepId }).then((ok) => {
						if (ok) setLaunched(true);
					});
				},
				pending,
			}
		: undefined;

	const hasExpandable = resolvedView.allExpandableIds.size > 0;
	const hasSuperseded = resolvedView.supersededRowCount > 0;
	const showToolbar = hasExpandable || hasSuperseded;

	return (
		<div className="space-y-[var(--sp-4)]">
			<ToneAlert tone="info" title="LLM calls">
				Attempts are billed per call; retries are counted separately.
			</ToneAlert>
			{showToolbar && (
				<div
					data-steps-toolbar=""
					data-steps-retry-bar={hasSuperseded ? "" : undefined}
					className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-3 py-2 text-xs"
				>
					<span className="text-secondary-foreground">
						<b className="text-foreground tabular-nums">
							{resolvedView.activeRows.length}
						</b>{" "}
						active {resolvedView.activeRows.length === 1 ? "step" : "steps"}
						{hasSuperseded && (
							<>
								{" "}
								·{" "}
								<span className="text-muted-foreground">
									{resolvedView.retriedStepCount} retried (
									{resolvedView.supersededRowCount} older{" "}
									{resolvedView.supersededRowCount === 1 ? "row" : "rows"}{" "}
									{anyPriorOpen ? "expanded inline" : "collapsed"})
								</span>
							</>
						)}
					</span>
					<div className="flex flex-wrap items-center gap-1.5">
						{hasExpandable && (
							<>
								<Button
									size="xs"
									variant="outline"
									data-steps-expand-all=""
									onClick={() => {
										setExpandMode("all");
										setExpandOverrides(new Map());
									}}
								>
									<ChevronsUpDown className="size-3" aria-hidden />
									Expand all
								</Button>
								<Button
									size="xs"
									variant="outline"
									data-steps-collapse-all=""
									onClick={() => {
										setExpandMode("none");
										setExpandOverrides(new Map());
									}}
								>
									<ChevronsDownUp className="size-3" aria-hidden />
									Collapse all
								</Button>
							</>
						)}
						{hasSuperseded && (
							<Button
								size="xs"
								variant={anyPriorOpen ? "default" : "outline"}
								aria-pressed={anyPriorOpen}
								data-toggle-superseded-steps=""
								onClick={() => {
									setPriorMode(anyPriorOpen ? "collapsed" : "expanded");
									setPriorOverrides(new Map());
								}}
							>
								<RotateCw className="size-3" aria-hidden />
								{anyPriorOpen
									? "Collapse older runs"
									: `Expand older runs (${resolvedView.supersededRowCount})`}
							</Button>
						)}
					</div>
				</div>
			)}
			{/* R76: replay refusal is data (the server re-checks the guard). */}
			{error && (
				<ToneAlert tone="error" title="Run control refused">
					{error.message}
				</ToneAlert>
			)}
			{launched && replay && (
				<ToneAlert tone="success" title="Replay launched">
					The recovered run appears in the probe's run list.{" "}
					<Link
						to={`/probes/${replay.probeId}`}
						className="font-medium text-accent underline-offset-3 hover:underline"
					>
						Open probe
					</Link>
				</ToneAlert>
			)}
			<StepsTable
				steps={steps}
				view={resolvedView}
				treeState={treeState}
				onStep={(pickedStep, pickedRow) =>
					setSelected({ step: pickedStep, row: pickedRow })
				}
				replay={replayControls}
			/>
			<StepDrawer
				step={liveActiveStep}
				executions={liveSelectedRow?.executions ?? selected?.row?.executions}
				initialExecutionNumber={
					liveSelectedRow?.executionNumber ?? selected?.row?.executionNumber
				}
				open={selected != null}
				onOpenChange={(o) => !o && setSelected(null)}
				replay={replayControls}
			/>
		</div>
	);
}
