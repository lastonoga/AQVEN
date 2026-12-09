import { statusMeta } from "@/lib/tones";
import { type Step, type StepStatus, isLazyBodyRef } from "@aqven/shared";

/** One recorded execution of a logical workflow step across initial run, HITL resume, or in-place retry. */
export interface StepExecutionEntry {
	/** 1-based chronological pass index for this logical step (`1..executions.length`). */
	executionNumber: number;
	/** 0-based index in the raw `run.steps` array (preserves unique React row keys and journal order). */
	rawIndex: number;
	/** Persisted Step DTO for this execution. */
	step: Step;
}

/** Aggregated metrics across a container step or virtual batch/loop group subtree. */
export interface StepSubtreeRollup {
	/** Number of concrete descendant `Step` rows inside `children` (excludes `priorTrees`). */
	descendantStepCount: number;
	/** Total LLM attempts across this node and its active `children` subtree. */
	attemptsCount: number;
	/** Total LLM cost (USD) across this node and its active `children` subtree. */
	costUsd: number;
	/** Sum of direct child step durations (useful for virtual groups and checkpoint-restored containers). */
	childrenDurationMs: number;
	/** True when any descendant in `children` has an error, warning (suspended), or live (running) status. */
	hasActiveIssue: boolean;
	/** Count of concrete steps inside `children` grouped by their persisted `StepStatus`. */
	statusCounts: ReadonlyArray<{ status: StepStatus; count: number }>;
}

export interface StepExecutionTreeNode {
	kind: "step";
	/** Stable unique tree node ID for expand/collapse state. */
	nodeId: string;
	step: Step;
	rawIndex: number;
	executionNumber: number;
	executions: StepExecutionEntry[];
	superseded: boolean;
	/** Present when `step` succeeded via checkpoint restore (`0` direct child rows) and inherited sub-steps from an earlier execution. */
	checkpointSource?: StepExecutionEntry;
	/** Active child tree nodes (concrete sub-steps and collapsible virtual batch/loop sub-groups). */
	children: StepTreeNode[];
	/** Superseded older executions (`#1..#K-1`) of THIS step, each carrying its own collapsible `children` subtree (collapsed by default). */
	priorTrees: StepExecutionTreeNode[];
	rollup: StepSubtreeRollup;
}

export interface StepVirtualGroupTreeNode {
	kind: "group";
	/** Stable unique tree node ID for expand/collapse state. */
	nodeId: string;
	/** Logical composite / batch / loop step ID (e.g. `prepare-shards`, `critic-loop`, `zone-divergent`). */
	parentId: string;
	superseded: boolean;
	/** Child tree nodes belonging to this composite/batch group. */
	children: StepTreeNode[];
	/** Superseded older passes of this virtual group when retried at top level in a standalone probe. */
	priorGroupTrees: StepVirtualGroupTreeNode[];
	executionNumber: number;
	totalExecutions: number;
	rollup: StepSubtreeRollup;
}

export type StepTreeNode = StepExecutionTreeNode | StepVirtualGroupTreeNode;

/** Flat step row projection preserved for callers/tests inspecting active vs all rows. */
export interface ResolvedStepRow {
	step: Step;
	rawIndex: number;
	executionNumber: number;
	executions: StepExecutionEntry[];
	superseded: boolean;
	checkpointSource?: StepExecutionEntry;
}

export interface ResolvedStepsView {
	/** Hierarchical tree roots for interactive expand/collapse rendering (with inline `priorTrees` on retried steps). */
	tree: StepTreeNode[];
	/** Node IDs expanded by default on initial load (smart progressive disclosure + Buildkite failure auto-expand). */
	defaultExpandedIds: ReadonlySet<string>;
	/** All expandable active container/group node IDs (for 1-click "Expand all"). */
	allExpandableIds: ReadonlySet<string>;
	/** All node IDs carrying `priorTrees` / `priorGroupTrees` (for 1-click "Show/Hide older runs"). */
	allPriorHolderIds: ReadonlySet<string>;
	/** Deduplicated flat active rows in DFS pre-order. */
	activeRows: ResolvedStepRow[];
	/** Full chronological/tree raw rows annotated with `superseded` and execution provenance. */
	allRows: ResolvedStepRow[];
	/** Count of superseded step rows collapsed inside older runs (`allRows.length - activeRows.length`). */
	supersededRowCount: number;
	/** Count of active logical steps that executed more than once across retries/resumes. */
	retriedStepCount: number;
}

interface RawStepNode {
	index: number;
	step: Step;
	explicitRowId?: string;
	boundRowId?: string;
	parent?: RawStepNode;
	children: RawStepNode[];
}

const HELPER_PARENT_SUFFIXES = [
	"-initial",
	"-finalize",
	"-result",
	"-prepare",
] as const;

/** All active (latest) runs expand by default; only older superseded runs start collapsed. */

function extractStepRowId(step: Step): string | undefined {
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

function canAttachParent(
	child: RawStepNode,
	candidateParent: RawStepNode,
): boolean {
	if (child === candidateParent) return false;
	let current: RawStepNode | undefined = candidateParent;
	while (current) {
		if (current === child) return false;
		current = current.parent;
	}
	return true;
}

function isDescendantOfStepId(
	node: RawStepNode | undefined,
	ancestorStepId: string,
): RawStepNode | undefined {
	let current = node;
	while (current) {
		if (current.step.id === ancestorStepId) return current;
		current = current.parent;
	}
	return undefined;
}

function buildRawExecutionForest(steps: readonly Step[]): {
	nodes: RawStepNode[];
	roots: RawStepNode[];
	concreteIds: Set<string>;
} {
	const nodes: RawStepNode[] = steps.map((step, index) => {
		const explicitRowId = extractStepRowId(step);
		return {
			index,
			step,
			explicitRowId,
			boundRowId: explicitRowId,
			children: [],
		};
	});
	const concreteIds = new Set(steps.map((s) => s.id));
	const byRowId = new Map<string, RawStepNode>();
	for (const node of nodes) {
		if (node.explicitRowId) {
			byRowId.set(node.explicitRowId, node);
		}
	}

	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i] as RawStepNode;
		const { parentStepRowId, parentStepId } = node.step;
		let parentNode: RawStepNode | undefined;

		if (parentStepRowId) {
			const exact = byRowId.get(parentStepRowId);
			if (exact && canAttachParent(node, exact)) {
				parentNode = exact;
			} else if (
				parentStepId &&
				parentStepId !== node.step.id &&
				concreteIds.has(parentStepId)
			) {
				for (let k = i - 1; k >= 0; k--) {
					const candidate = nodes[k] as RawStepNode;
					if (
						candidate.step.id === parentStepId &&
						!candidate.boundRowId &&
						canAttachParent(node, candidate)
					) {
						parentNode = candidate;
						break;
					}
				}
				if (!parentNode) {
					for (let k = i + 1; k < nodes.length; k++) {
						const candidate = nodes[k] as RawStepNode;
						if (
							candidate.step.id === parentStepId &&
							!candidate.boundRowId &&
							canAttachParent(node, candidate)
						) {
							parentNode = candidate;
							break;
						}
					}
				}
				if (parentNode) {
					parentNode.boundRowId = parentStepRowId;
					byRowId.set(parentStepRowId, parentNode);
				}
			}
		} else if (
			parentStepId &&
			parentStepId !== node.step.id &&
			concreteIds.has(parentStepId)
		) {
			const prevAncestor =
				i > 0 ? isDescendantOfStepId(nodes[i - 1], parentStepId) : undefined;
			if (prevAncestor && canAttachParent(node, prevAncestor)) {
				parentNode = prevAncestor;
			}
		}

		if (parentNode) {
			node.parent = parentNode;
			parentNode.children.push(node);
		}
	}

	return {
		nodes,
		roots: nodes.filter((n) => !n.parent),
		concreteIds,
	};
}

function logicalStepKey(step: Step, loopOccurrenceIndex: number): string {
	if (step.iteration != null) {
		return `${step.id}::iter:${step.iteration}`;
	}
	if (step.pattern === "loop-iteration") {
		return `${step.id}::loop:${loopOccurrenceIndex}`;
	}
	return step.id;
}

function helperCandidatePrefix(
	stepId: string,
	disallowedIds: ReadonlySet<string>,
): string | undefined {
	for (const suffix of HELPER_PARENT_SUFFIXES) {
		if (stepId.endsWith(suffix)) {
			const candidate = stepId.slice(0, -suffix.length);
			if (candidate.length > 0 && !disallowedIds.has(candidate)) {
				return candidate;
			}
		}
	}
	return undefined;
}

/**
 * Assign virtual group IDs to sibling steps:
 * - At root scope (`containerStepId === undefined`), honors explicit virtual `parentStepId`s
 *   (not in `concreteIds`) and composite helper suffixes (`-initial`, `-finalize`, `-result`, `-prepare`).
 * - Inside a concrete container (`containerStepId !== undefined`), detects inner `foreach-item` /
 *   `loop-iteration` bracket prefixes (`<group>[...]`) plus matching composite helpers
 *   (including `<group>-*` branches preceding `<group>-result`) when >= 2 contiguous siblings share the group.
 */
function computeSiblingGroupIds(
	steps: readonly Step[],
	concreteIds: ReadonlySet<string>,
	containerStepId?: string,
): (string | undefined)[] {
	const siblingById = new Map<string, Step>();
	const siblingIds = new Set<string>();
	for (const s of steps) {
		siblingIds.add(s.id);
		if (!siblingById.has(s.id)) siblingById.set(s.id, s);
	}

	if (containerStepId === undefined) {
		const findVirtualRoot = (step: Step): string | undefined => {
			const visited = new Set<string>([step.id]);
			let current: Step | undefined = step;
			while (current?.parentStepId) {
				const pid = current.parentStepId;
				if (visited.has(pid)) return undefined;
				if (!concreteIds.has(pid) && !siblingById.has(pid)) return pid;
				visited.add(pid);
				current = siblingById.get(pid);
			}
			return undefined;
		};

		const explicitVirtualParents = new Set<string>();
		const helperCounts = new Map<string, number>();

		for (const s of steps) {
			const vp = findVirtualRoot(s);
			if (vp) {
				explicitVirtualParents.add(vp);
			} else if (!s.parentStepId) {
				const cand = helperCandidatePrefix(s.id, concreteIds);
				if (cand) {
					helperCounts.set(cand, (helperCounts.get(cand) ?? 0) + 1);
				}
			}
		}

		return steps.map((s) => {
			const vp = findVirtualRoot(s);
			if (vp) return vp;
			if (!s.parentStepId) {
				const cand = helperCandidatePrefix(s.id, concreteIds);
				if (
					cand &&
					(explicitVirtualParents.has(cand) ||
						(helperCounts.get(cand) ?? 0) >= 2)
				) {
					return cand;
				}
			}
			return undefined;
		});
	}

	// Inside a concrete container step (e.g. `service.prepare` or `zone.prepare`):
	const disallowed = new Set<string>(siblingIds);
	disallowed.add(containerStepId);

	const bracketPrefixes = new Map<string, number>();
	const resultHelperPrefixes = new Set<string>();

	for (const s of steps) {
		const bracketMatch = /^([^[\]]+)\[[^\]]+\]/.exec(s.id);
		if (bracketMatch?.[1] && !disallowed.has(bracketMatch[1])) {
			const p = bracketMatch[1];
			bracketPrefixes.set(p, (bracketPrefixes.get(p) ?? 0) + 1);
		}
		if (s.id.endsWith("-result")) {
			const cand = s.id.slice(0, -"-result".length);
			if (cand.length > 0 && !disallowed.has(cand)) {
				resultHelperPrefixes.add(cand);
			}
		}
	}

	const rawCandidates = steps.map((s) => {
		const bracketMatch = /^([^[\]]+)\[[^\]]+\]/.exec(s.id);
		if (bracketMatch?.[1] && !disallowed.has(bracketMatch[1])) {
			return bracketMatch[1];
		}
		const helperCand = helperCandidatePrefix(s.id, disallowed);
		if (
			helperCand &&
			(bracketPrefixes.has(helperCand) || resultHelperPrefixes.has(helperCand))
		) {
			return helperCand;
		}
		for (const resPrefix of resultHelperPrefixes) {
			if (s.id.startsWith(`${resPrefix}-`)) {
				return resPrefix;
			}
		}
		return undefined;
	});

	// Inside a concrete container, only form a sub-group folder when >= 2 contiguous
	// siblings share that sub-group (avoids wrapping a 1-item `collect[item]` in an extra folder).
	const finalGroupIds: (string | undefined)[] = new Array(steps.length).fill(
		undefined,
	);
	let idx = 0;
	while (idx < rawCandidates.length) {
		const cand = rawCandidates[idx];
		if (!cand) {
			idx += 1;
			continue;
		}
		let end = idx + 1;
		while (end < rawCandidates.length && rawCandidates[end] === cand) {
			end += 1;
		}
		if (end - idx >= 2) {
			for (let k = idx; k < end; k++) {
				finalGroupIds[k] = cand;
			}
		}
		idx = end;
	}

	// Promote 1-item partial passes (e.g. a 1-shard cancelled/failed pass followed by
	// a full multi-shard pass of the same group) into that same virtual group so they
	// collapse cleanly into `priorGroupTrees` rather than rendering as stray active errors.
	const activeMultiItemGroups = new Set<string>(
		finalGroupIds.filter((g): g is string => g !== undefined),
	);
	if (activeMultiItemGroups.size > 0) {
		for (let k = 0; k < rawCandidates.length; k++) {
			const cand = rawCandidates[k];
			if (cand && activeMultiItemGroups.has(cand)) {
				finalGroupIds[k] = cand;
			}
		}
	}
	return finalGroupIds;
}

type ScopeUnit =
	| { kind: "single"; unitKey: string; stepKey: string; node: RawStepNode }
	| {
			kind: "vgroup";
			unitKey: string;
			groupId: string;
			nodes: RawStepNode[];
	  };

function partitionScopeUnits(
	siblings: readonly RawStepNode[],
	concreteIds: ReadonlySet<string>,
	containerStepId?: string,
): ScopeUnit[] {
	const groupIds = computeSiblingGroupIds(
		siblings.map((n) => n.step),
		concreteIds,
		containerStepId,
	);
	const units: ScopeUnit[] = [];
	let loopCounter = 0;
	let i = 0;

	while (i < siblings.length) {
		const groupId = groupIds[i];
		if (!groupId) {
			const node = siblings[i] as RawStepNode;
			const stepKey = logicalStepKey(node.step, loopCounter++);
			units.push({
				kind: "single",
				unitKey: `single:${stepKey}`,
				stepKey,
				node,
			});
			i += 1;
			continue;
		}

		const blockNodes: RawStepNode[] = [];
		const seenKeys = new Set<string>();
		let prevKey: string | undefined;
		let blockLoopCounter = 0;

		while (i < siblings.length && groupIds[i] === groupId) {
			const candidate = siblings[i] as RawStepNode;
			const candKey = logicalStepKey(candidate.step, blockLoopCounter);
			if (seenKeys.has(candKey) && prevKey !== candKey) {
				break;
			}
			blockNodes.push(candidate);
			seenKeys.add(candKey);
			prevKey = candKey;
			blockLoopCounter += 1;
			i += 1;
		}

		units.push({
			kind: "vgroup",
			unitKey: `vgroup:${groupId}`,
			groupId,
			nodes: blockNodes,
		});
	}

	return units;
}

function isStepSuccessTone(step: Step): boolean {
	return statusMeta("step", step.status).tone === "success";
}

function stepHasActiveIssue(step: Step): boolean {
	const meta = statusMeta("step", step.status);
	return meta.tone === "error" || meta.tone === "warning" || Boolean(meta.live);
}

function computeRollup(
	ownStep: Step | undefined,
	children: readonly StepTreeNode[],
): StepSubtreeRollup {
	let descendantStepCount = 0;
	let attemptsCount = ownStep ? ownStep.attempts.length : 0;
	let costUsd = ownStep ? ownStep.costUsd : 0;
	let childrenDurationMs = 0;
	let hasActiveIssue = false;
	const statusMap = new Map<StepStatus, number>();

	const tallyStatus = (status: StepStatus) => {
		statusMap.set(status, (statusMap.get(status) ?? 0) + 1);
	};

	const collectDescendantStatuses = (nodes: readonly StepTreeNode[]) => {
		for (const child of nodes) {
			if (child.kind === "step") {
				tallyStatus(child.step.status);
			} else {
				collectDescendantStatuses(child.children);
			}
		}
	};
	collectDescendantStatuses(children);

	for (const child of children) {
		if (child.kind === "step") {
			descendantStepCount += 1 + child.rollup.descendantStepCount;
			attemptsCount += child.rollup.attemptsCount;
			costUsd += child.rollup.costUsd;
			childrenDurationMs += child.step.durationMs;
			if (stepHasActiveIssue(child.step) || child.rollup.hasActiveIssue) {
				hasActiveIssue = true;
			}
		} else {
			descendantStepCount += child.rollup.descendantStepCount;
			attemptsCount += child.rollup.attemptsCount;
			costUsd += child.rollup.costUsd;
			childrenDurationMs += child.rollup.childrenDurationMs;
			if (child.rollup.hasActiveIssue) {
				hasActiveIssue = true;
			}
		}
	}

	return {
		descendantStepCount,
		attemptsCount,
		costUsd,
		childrenDurationMs,
		hasActiveIssue,
		statusCounts: [...statusMap.entries()].map(([status, count]) => ({
			status,
			count,
		})),
	};
}

function toExecutionEntries(
	nodes: readonly RawStepNode[],
): StepExecutionEntry[] {
	return nodes.map((n, idx) => ({
		executionNumber: idx + 1,
		rawIndex: n.index,
		step: n.step,
	}));
}

/** Build a superseded historical subtree (recursively grouping inner batch/loop children so old runs stay tidy!). */
function buildSupersededStepSubtree(
	rawNode: RawStepNode,
	executionNumber: number,
	executions: StepExecutionEntry[],
	concreteIds: ReadonlySet<string>,
	pathPrefix: string,
): StepExecutionTreeNode {
	const nodeId = `${pathPrefix}/s:${rawNode.index}`;
	const children = buildScopeTreeNodes(
		rawNode.children,
		concreteIds,
		new Map(),
		true,
		rawNode.step.id,
		nodeId,
	);
	return {
		kind: "step",
		nodeId,
		step: rawNode.step,
		rawIndex: rawNode.index,
		executionNumber,
		executions,
		superseded: true,
		children,
		priorTrees: [],
		rollup: computeRollup(rawNode.step, children),
	};
}

function buildStepTreeNode(
	localExecNodesUnsorted: readonly RawStepNode[],
	inheritedPriorNodes: readonly RawStepNode[],
	concreteIds: ReadonlySet<string>,
	forceSuperseded: boolean,
	pathPrefix: string,
): StepExecutionTreeNode {
	const localExecNodes = [...localExecNodesUnsorted].sort(
		(a, b) => a.index - b.index,
	);
	const allExecNodes = [...inheritedPriorNodes, ...localExecNodes].sort(
		(a, b) => a.index - b.index,
	);
	const executions = toExecutionEntries(allExecNodes);
	const latest = (localExecNodes[localExecNodes.length - 1] ??
		allExecNodes[allExecNodes.length - 1]) as RawStepNode;
	const latestEntry =
		executions.find((e) => e.rawIndex === latest.index) ??
		(executions[executions.length - 1] as StepExecutionEntry);

	if (forceSuperseded) {
		return buildSupersededStepSubtree(
			latest,
			latestEntry.executionNumber,
			executions,
			concreteIds,
			pathPrefix,
		);
	}

	const nodeId = `${pathPrefix}/s:${latest.index}`;

	let childSource = latest;
	if (latest.children.length === 0 && isStepSuccessTone(latest.step)) {
		for (let k = allExecNodes.length - 2; k >= 0; k--) {
			const earlier = allExecNodes[k] as RawStepNode;
			if (earlier.children.length > 0 && isStepSuccessTone(earlier.step)) {
				childSource = earlier;
				break;
			}
		}
	}

	const checkpointSource =
		childSource !== latest
			? executions.find((e) => e.rawIndex === childSource.index)
			: undefined;

	const priorChildrenByKey = new Map<string, RawStepNode[]>();
	for (const exec of allExecNodes) {
		if (exec === childSource) continue;
		let childLoopCounter = 0;
		for (const child of exec.children) {
			const cKey = logicalStepKey(child.step, childLoopCounter++);
			const list = priorChildrenByKey.get(cKey);
			if (list) list.push(child);
			else priorChildrenByKey.set(cKey, [child]);
		}
	}

	const children = buildScopeTreeNodes(
		childSource.children,
		concreteIds,
		priorChildrenByKey,
		false,
		latest.step.id,
		nodeId,
	);

	// Attach inline collapsible `priorTrees` ONLY for retries that occurred at THIS scope level
	// (`localExecNodes.slice(0, -1)`), so ancestor retries (like `enrich`) own their older subtrees
	// once without duplicating them on every child shard!
	const priorTrees: StepExecutionTreeNode[] = localExecNodes
		.slice(0, -1)
		.map((oldNode, idx) => {
			const execNum =
				executions.find((e) => e.rawIndex === oldNode.index)?.executionNumber ??
				idx + 1;
			return buildSupersededStepSubtree(
				oldNode,
				execNum,
				executions,
				concreteIds,
				`${nodeId}/p:${idx}`,
			);
		});

	return {
		kind: "step",
		nodeId,
		step: latest.step,
		rawIndex: latest.index,
		executionNumber: latestEntry.executionNumber,
		executions,
		superseded: false,
		...(checkpointSource ? { checkpointSource } : {}),
		children,
		priorTrees,
		rollup: computeRollup(latest.step, children),
	};
}

function buildVirtualGroupPassNode(
	groupId: string,
	passNodes: readonly RawStepNode[],
	passNumber: number,
	totalPasses: number,
	concreteIds: ReadonlySet<string>,
	groupPriorByStepKey: ReadonlyMap<string, RawStepNode[]>,
	superseded: boolean,
	pathPrefix: string,
	priorGroupTrees: StepVirtualGroupTreeNode[],
): StepVirtualGroupTreeNode {
	const firstIdx = passNodes[0]?.index ?? 0;
	const nodeId = `${pathPrefix}/g:${groupId}:${firstIdx}`;

	const localBuckets = new Map<string, RawStepNode[]>();
	const lastInGroupByKey = new Map<string, number>();
	let winLoopCounter = 0;
	const winKeys = passNodes.map((n) =>
		logicalStepKey(n.step, winLoopCounter++),
	);

	passNodes.forEach((n, nIdx) => {
		const sKey = winKeys[nIdx] as string;
		const list = localBuckets.get(sKey);
		if (list) list.push(n);
		else localBuckets.set(sKey, [n]);
		lastInGroupByKey.set(sKey, nIdx);
	});

	const groupChildren: StepTreeNode[] = [];
	passNodes.forEach((_n, nIdx) => {
		const sKey = winKeys[nIdx] as string;
		if (lastInGroupByKey.get(sKey) !== nIdx) return;
		const localNodes = localBuckets.get(sKey) ?? [];
		const inheritedNodes = superseded
			? []
			: (groupPriorByStepKey.get(sKey) ?? []);
		groupChildren.push(
			buildStepTreeNode(
				localNodes,
				inheritedNodes,
				concreteIds,
				superseded,
				nodeId,
			),
		);
	});

	return {
		kind: "group",
		nodeId,
		parentId: groupId,
		superseded,
		children: groupChildren,
		priorGroupTrees,
		executionNumber: passNumber,
		totalExecutions: totalPasses,
		rollup: computeRollup(undefined, groupChildren),
	};
}

function buildScopeTreeNodes(
	siblings: readonly RawStepNode[],
	concreteIds: ReadonlySet<string>,
	inheritedPriorByStepKey: ReadonlyMap<string, RawStepNode[]> = new Map(),
	forceSuperseded = false,
	containerStepId?: string,
	pathPrefix = "root",
): StepTreeNode[] {
	if (siblings.length === 0) return [];
	const units = partitionScopeUnits(siblings, concreteIds, containerStepId);

	if (forceSuperseded) {
		return units.map((unit) => {
			if (unit.kind === "single") {
				return buildStepTreeNode(
					[unit.node],
					[],
					concreteIds,
					true,
					pathPrefix,
				);
			}
			return buildVirtualGroupPassNode(
				unit.groupId,
				unit.nodes,
				1,
				1,
				concreteIds,
				new Map(),
				true,
				pathPrefix,
				[],
			);
		});
	}

	const unitsByKey = new Map<string, ScopeUnit[]>();
	const lastUnitIndexByKey = new Map<string, number>();
	units.forEach((unit, idx) => {
		const list = unitsByKey.get(unit.unitKey);
		if (list) list.push(unit);
		else unitsByKey.set(unit.unitKey, [unit]);
		lastUnitIndexByKey.set(unit.unitKey, idx);
	});

	const result: StepTreeNode[] = [];

	units.forEach((unit, idx) => {
		if (lastUnitIndexByKey.get(unit.unitKey) !== idx) return;
		const unitHistory = unitsByKey.get(unit.unitKey) ?? [unit];

		if (unit.kind === "single") {
			const prior = inheritedPriorByStepKey.get(unit.stepKey) ?? [];
			const localNodes = unitHistory
				.filter(
					(u): u is Extract<ScopeUnit, { kind: "single" }> =>
						u.kind === "single",
				)
				.map((u) => u.node);
			const explicitlySuperseded = Boolean(unit.node.step.superseded);
			result.push(
				buildStepTreeNode(
					localNodes,
					prior,
					concreteIds,
					explicitlySuperseded,
					pathPrefix,
				),
			);
			return;
		}

		const allGroupPasses = unitHistory.filter(
			(u): u is Extract<ScopeUnit, { kind: "vgroup" }> => u.kind === "vgroup",
		);
		const priorGroupPasses = allGroupPasses.slice(0, -1);

		const groupPriorByStepKey = new Map<string, RawStepNode[]>();
		for (const [k, v] of inheritedPriorByStepKey) {
			groupPriorByStepKey.set(k, [...v]);
		}
		for (const pass of priorGroupPasses) {
			let passLoopCounter = 0;
			for (const n of pass.nodes) {
				const sKey = logicalStepKey(n.step, passLoopCounter++);
				const list = groupPriorByStepKey.get(sKey);
				if (list) list.push(n);
				else groupPriorByStepKey.set(sKey, [n]);
			}
		}

		const winningFirstIdx = unit.nodes[0]?.index ?? 0;
		const groupBasePrefix = `${pathPrefix}/g:${unit.groupId}:${winningFirstIdx}`;
		const priorGroupTrees = priorGroupPasses.map((pass, pIdx) =>
			buildVirtualGroupPassNode(
				unit.groupId,
				pass.nodes,
				pIdx + 1,
				allGroupPasses.length,
				concreteIds,
				new Map(),
				true,
				`${groupBasePrefix}/pg:${pIdx}`,
				[],
			),
		);

		const groupExplicitlySuperseded = unit.nodes.every((n) =>
			Boolean(n.step.superseded),
		);
		result.push(
			buildVirtualGroupPassNode(
				unit.groupId,
				unit.nodes,
				allGroupPasses.length,
				allGroupPasses.length,
				concreteIds,
				groupPriorByStepKey,
				groupExplicitlySuperseded,
				pathPrefix,
				priorGroupTrees,
			),
		);
	});

	return result;
}

function collectExpandSets(roots: readonly StepTreeNode[]): {
	defaultExpandedIds: Set<string>;
	allExpandableIds: Set<string>;
	allPriorHolderIds: Set<string>;
} {
	const defaultExpandedIds = new Set<string>();
	const allExpandableIds = new Set<string>();
	const allPriorHolderIds = new Set<string>();

	const visitActive = (node: StepTreeNode) => {
		if (node.kind === "step" && node.priorTrees.length > 0) {
			allPriorHolderIds.add(node.nodeId);
		} else if (node.kind === "group" && node.priorGroupTrees.length > 0) {
			allPriorHolderIds.add(node.nodeId);
		}

		if (node.superseded) return;
		if (node.children.length === 0) return;
		allExpandableIds.add(node.nodeId);
		// All active (latest) containers & groups start expanded by default;
		// only older superseded runs (`priorTrees` / `priorGroupTrees`) start collapsed!
		defaultExpandedIds.add(node.nodeId);

		for (const child of node.children) {
			visitActive(child);
		}
	};

	for (const root of roots) {
		visitActive(root);
	}

	return { defaultExpandedIds, allExpandableIds, allPriorHolderIds };
}

/**
 * Build the collapsible execution tree (`tree`), smart default expansion sets,
 * deduplicated active rows (`activeRows`), and annotated full history (`allRows`).
 */
export function resolveStepsView(steps: readonly Step[]): ResolvedStepsView {
	if (steps.length === 0) {
		return {
			tree: [],
			defaultExpandedIds: new Set(),
			allExpandableIds: new Set(),
			allPriorHolderIds: new Set(),
			activeRows: [],
			allRows: [],
			supersededRowCount: 0,
			retriedStepCount: 0,
		};
	}

	const { nodes, roots, concreteIds } = buildRawExecutionForest(steps);
	const tree = buildScopeTreeNodes(roots, concreteIds);

	const activeRows: ResolvedStepRow[] = [];
	const activeRawIndices = new Set<number>();
	const provenanceByRawIndex = new Map<
		number,
		{
			executionNumber: number;
			executions: StepExecutionEntry[];
			checkpointSource?: StepExecutionEntry;
		}
	>();

	const flattenActive = (items: readonly StepTreeNode[]) => {
		for (const item of items) {
			if (item.superseded) continue;
			if (item.kind === "group") {
				flattenActive(item.children);
				continue;
			}
			for (const entry of item.executions) {
				provenanceByRawIndex.set(entry.rawIndex, {
					executionNumber: entry.executionNumber,
					executions: item.executions,
					...(entry.rawIndex === item.rawIndex && item.checkpointSource
						? { checkpointSource: item.checkpointSource }
						: {}),
				});
			}
			activeRawIndices.add(item.rawIndex);
			activeRows.push({
				step: item.step,
				rawIndex: item.rawIndex,
				executionNumber: item.executionNumber,
				executions: item.executions,
				superseded: false,
				...(item.checkpointSource
					? { checkpointSource: item.checkpointSource }
					: {}),
			});
			flattenActive(item.children);
		}
	};

	flattenActive(tree);

	const orphanBuckets = new Map<string, RawStepNode[]>();
	for (const node of nodes) {
		if (provenanceByRawIndex.has(node.index)) continue;
		const scopePrefix = node.step.parentStepId ?? "";
		const key = `${scopePrefix}::${logicalStepKey(node.step, node.index)}`;
		const list = orphanBuckets.get(key);
		if (list) list.push(node);
		else orphanBuckets.set(key, [node]);
	}
	for (const bucket of orphanBuckets.values()) {
		const entries = toExecutionEntries(bucket);
		for (const entry of entries) {
			provenanceByRawIndex.set(entry.rawIndex, {
				executionNumber: entry.executionNumber,
				executions: entries,
			});
		}
	}

	const allRows: ResolvedStepRow[] = nodes.map((node) => {
		const prov = provenanceByRawIndex.get(node.index);
		const executions = prov?.executions ?? [
			{ executionNumber: 1, rawIndex: node.index, step: node.step },
		];
		const executionNumber = prov?.executionNumber ?? 1;
		return {
			step: node.step,
			rawIndex: node.index,
			executionNumber,
			executions,
			superseded: !activeRawIndices.has(node.index),
			...(prov?.checkpointSource
				? { checkpointSource: prov.checkpointSource }
				: {}),
		};
	});

	const retriedStepCount = activeRows.filter(
		(row) => row.executions.length > 1,
	).length;

	const { defaultExpandedIds, allExpandableIds, allPriorHolderIds } =
		collectExpandSets(tree);

	return {
		tree,
		defaultExpandedIds,
		allExpandableIds,
		allPriorHolderIds,
		activeRows,
		allRows,
		supersededRowCount: allRows.length - activeRows.length,
		retriedStepCount,
	};
}
