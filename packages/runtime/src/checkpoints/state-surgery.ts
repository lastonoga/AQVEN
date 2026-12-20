/**
 * Single DRY implementation of `CheckpointSurgeryPort` for VoltAgent durable
 * stage-graph eviction, replay target resolution, and durable replay inspection.
 */
import type { Client } from "@libsql/client";
import type { WorkflowStateEntry } from "@voltagent/core";
import { CheckpointStateError } from "../errors";
import type {
	CheckpointSurgeryPort,
	DurableCompletedStageMeta,
	DurableReplayInspection,
	StageCheckpointEvictionPlan,
	TopLevelStepStageMapping,
} from "../ports/checkpoint-port";
import { RESTART_CHECKPOINT_KEY, isRecord } from "./compactor";
import { WORKFLOW_STATES_TABLE } from "./retention";

export type {
	CheckpointSurgeryPort,
	DurableCompletedStageMeta,
	DurableReplayInspection,
	StageCheckpointEvictionPlan,
	TopLevelStepStageMapping,
};

export interface StageGraphLike {
	edges: readonly { from: string; to: string }[];
}

export interface StageGraphNodeLineageLike {
	id: string;
	branchGroup?: string;
	parentPipelineStageId?: string;
}

export type DurableReplayState = "missing" | "running" | "terminal";

/**
 * Strips legacy embedded `.output` payloads from `completedStages` entries,
 * retaining only lightweight `{ skipped, refStepId }` metadata.
 */
export function stripLegacyCompletedOutputs(
	raw: Record<string, unknown> | undefined,
): Record<string, DurableCompletedStageMeta> {
	if (!isRecord(raw)) return {};
	const clean: Record<string, DurableCompletedStageMeta> = {};
	for (const [key, val] of Object.entries(raw)) {
		if (isRecord(val)) {
			clean[key] = {
				skipped: Boolean(val.skipped),
				...(typeof val.refStepId === "string"
					? { refStepId: val.refStepId }
					: {}),
			};
		}
	}
	return clean;
}

/**
 * Expands a seed set of stage IDs transitively across all downstream DAG edges.
 */
export function expandTransitiveDownstreamStages(
	graph: StageGraphLike,
	seedStageIds: Iterable<string>,
): Set<string> {
	const adj = new Map<string, string[]>();
	for (const edge of graph.edges) {
		const next = adj.get(edge.from) ?? [];
		next.push(edge.to);
		adj.set(edge.from, next);
	}
	const visited = new Set<string>();
	const queue: string[] = [];
	for (const id of seedStageIds) {
		if (!visited.has(id)) {
			visited.add(id);
			queue.push(id);
		}
	}
	while (queue.length > 0) {
		const curr = queue.shift() as string;
		for (const next of adj.get(curr) ?? []) {
			if (!visited.has(next)) {
				visited.add(next);
				queue.push(next);
			}
		}
	}
	return visited;
}

/**
 * Computes the complete set of stage keys, short leaf aliases, `.andAll` branch
 * groups, and nested `.andPipeline` container prefixes to evict from `completedStages`.
 */
export function collectEvictedCompletionKeys(
	evictedStages: Iterable<string>,
	nodes?: Iterable<StageGraphNodeLineageLike>,
	initialContainerIds?: Iterable<string>,
): {
	keysToDeleteFromCompleted: Set<string>;
	evictedContainerIds: Set<string>;
} {
	const nodeById = new Map<string, StageGraphNodeLineageLike>();
	if (nodes) {
		for (const node of nodes) {
			nodeById.set(node.id, node);
		}
	}
	const keysToDeleteFromCompleted = new Set<string>();
	const evictedContainerIds = new Set<string>(initialContainerIds ?? []);
	for (const cid of evictedContainerIds) {
		keysToDeleteFromCompleted.add(cid);
		if (cid.includes("/")) {
			keysToDeleteFromCompleted.add(cid.slice(cid.lastIndexOf("/") + 1));
		}
	}
	for (const sid of evictedStages) {
		keysToDeleteFromCompleted.add(sid);
		if (sid.includes("/")) {
			keysToDeleteFromCompleted.add(sid.slice(sid.lastIndexOf("/") + 1));
		}
		const node = nodeById.get(sid);
		if (node?.branchGroup) {
			evictedContainerIds.add(node.branchGroup);
			keysToDeleteFromCompleted.add(node.branchGroup);
			if (node.branchGroup.includes("/")) {
				keysToDeleteFromCompleted.add(
					node.branchGroup.slice(node.branchGroup.lastIndexOf("/") + 1),
				);
			}
		}
		if (node?.parentPipelineStageId) {
			const parts = node.parentPipelineStageId.split("/");
			let acc = "";
			for (const part of parts) {
				acc = acc ? `${acc}/${part}` : part;
				evictedContainerIds.add(acc);
				keysToDeleteFromCompleted.add(acc);
				keysToDeleteFromCompleted.add(part);
			}
		}
	}
	return { keysToDeleteFromCompleted, evictedContainerIds };
}

function eventStepIndexOf(event: unknown): number | undefined {
	if (!isRecord(event)) return undefined;
	if (
		typeof event.stepIndex === "number" &&
		Number.isInteger(event.stepIndex)
	) {
		return event.stepIndex;
	}
	if (!isRecord(event.metadata)) return undefined;
	const raw = event.metadata.stepIndex;
	const parsed = typeof raw === "string" ? Number(raw) : raw;
	return typeof parsed === "number" && Number.isInteger(parsed)
		? parsed
		: undefined;
}

function eventStepIdOf(event: unknown): string | undefined {
	if (!isRecord(event)) return undefined;
	if (typeof event.stepId === "string" && event.stepId.length > 0) {
		return event.stepId;
	}
	if (!isRecord(event.metadata)) return undefined;
	const raw = event.metadata.stepId;
	return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

/**
 * Checks whether a historical VoltAgent `stepData` snapshot or `step-complete`
 * event exists for `stepId` / `stepIndex`.
 */
export function hasHistoricalSnapshot(
	sourceState: WorkflowStateEntry,
	stepId: string,
	stepIndex: number,
): boolean {
	const checkpoint = isRecord(sourceState.metadata?.[RESTART_CHECKPOINT_KEY])
		? sourceState.metadata[RESTART_CHECKPOINT_KEY]
		: undefined;
	const stepData = isRecord(checkpoint?.stepData) ? checkpoint.stepData : {};
	if (isRecord(stepData[stepId])) return true;
	const events = Array.isArray(sourceState.events) ? sourceState.events : [];
	return events.some((candidate) => {
		if (!isRecord(candidate) || candidate.type !== "step-complete") {
			return false;
		}
		const candId =
			eventStepIdOf(candidate) ??
			(typeof candidate.from === "string" && candidate.from.length > 0
				? candidate.from
				: typeof candidate.name === "string" && candidate.name.length > 0
					? candidate.name
					: undefined);
		if (candId !== undefined) {
			return candId === stepId;
		}
		return eventStepIndexOf(candidate) === stepIndex;
	});
}

export { hasHistoricalSnapshot as hasHistoricalVoltAgentSnapshot };

/**
 * Mutates a VoltAgent `WorkflowStateEntry` in memory before `timeTravel` replay:
 * strips legacy embedded `.output` blobs, applies `hydratedCompleted`, deletes
 * evicted stage keys across `completedStages` / `pendingCheckFailures` /
 * `suspendedChildExecutions` / `autoResumedStages`, syncs both top-level
 * `workflowState` and `metadata.__voltagent_restart_checkpoint.workflowState`,
 * and coerces orphaned `status === "running"` checkpoints to `"cancelled"`.
 */
export function applyStageEvictionToState(
	sourceState: WorkflowStateEntry,
	plan: StageCheckpointEvictionPlan,
): WorkflowStateEntry {
	const rawCheckpoint = isRecord(sourceState.metadata?.[RESTART_CHECKPOINT_KEY])
		? sourceState.metadata[RESTART_CHECKPOINT_KEY]
		: undefined;
	const cpWfState = isRecord(rawCheckpoint?.workflowState)
		? rawCheckpoint.workflowState
		: undefined;
	const topWfState = isRecord(sourceState.workflowState)
		? sourceState.workflowState
		: undefined;

	const existingCompleted = stripLegacyCompletedOutputs({
		...(isRecord(topWfState?.completedStages)
			? topWfState.completedStages
			: {}),
		...(isRecord(cpWfState?.completedStages) ? cpWfState.completedStages : {}),
	});
	const mergedCompleted: Record<string, DurableCompletedStageMeta> = {
		...existingCompleted,
		...plan.hydratedCompleted,
	};
	for (const sid of plan.evictedStages) {
		delete mergedCompleted[sid];
	}
	if (plan.evictedContainerIds) {
		for (const cid of plan.evictedContainerIds) {
			delete mergedCompleted[cid];
		}
	}
	if (plan.keysToDeleteFromCompleted) {
		for (const key of plan.keysToDeleteFromCompleted) {
			delete mergedCompleted[key];
		}
	}

	const cleanStaleStageKeys = (
		raw: unknown,
	): Record<string, unknown> | undefined => {
		if (!isRecord(raw)) return undefined;
		const copy = { ...raw };
		for (const sid of plan.evictedStages) {
			delete copy[sid];
		}
		if (plan.keysToDeleteFromCompleted) {
			for (const key of plan.keysToDeleteFromCompleted) {
				delete copy[key];
			}
		}
		for (const sid of Object.keys(mergedCompleted)) {
			delete copy[sid];
		}
		return copy;
	};

	const baseWfState: Record<string, unknown> = {
		...(topWfState ?? {}),
		...(cpWfState ?? {}),
	};
	const nextPending = cleanStaleStageKeys(baseWfState.pendingCheckFailures);
	const nextSuspended = cleanStaleStageKeys(
		baseWfState.suspendedChildExecutions,
	);
	const nextAutoResumed = cleanStaleStageKeys(baseWfState.autoResumedStages);

	const nextWfState: Record<string, unknown> = {
		...baseWfState,
		completedStages: mergedCompleted,
		...(nextPending ? { pendingCheckFailures: nextPending } : {}),
		...(nextSuspended ? { suspendedChildExecutions: nextSuspended } : {}),
		...(nextAutoResumed ? { autoResumedStages: nextAutoResumed } : {}),
	};

	return {
		...sourceState,
		...(sourceState.status === "running"
			? { status: "cancelled" as const }
			: {}),
		workflowState: nextWfState,
		...(rawCheckpoint && isRecord(sourceState.metadata)
			? {
					metadata: {
						...sourceState.metadata,
						[RESTART_CHECKPOINT_KEY]: {
							...rawCheckpoint,
							workflowState: nextWfState,
						},
					},
				}
			: {}),
	};
}

/**
 * Resolves the first top-level VoltAgent workflow step ID that either lacks
 * a historical `step-complete` snapshot, is an explicitly evicted container
 * entry boundary, or contains an incomplete/evicted stage.
 */
export function resolveReplayTargetStepId(
	effectiveState: WorkflowStateEntry,
	workflowSteps: readonly { id: string }[],
	topLevelSteps: readonly TopLevelStepStageMapping[],
	plan: StageCheckpointEvictionPlan,
	pipelineId: string,
): string {
	const wfStateRec = isRecord(effectiveState.workflowState)
		? effectiveState.workflowState
		: {};
	const completedRec = isRecord(wfStateRec.completedStages)
		? wfStateRec.completedStages
		: {};
	const stepStagesById = new Map(
		topLevelSteps.map((entry) => [entry.stepId, entry]),
	);

	for (let stepIdx = 0; stepIdx < workflowSteps.length; stepIdx += 1) {
		const wfStep = workflowSteps[stepIdx];
		if (!wfStep) continue;
		if (!hasHistoricalSnapshot(effectiveState, wfStep.id, stepIdx)) {
			return wfStep.id;
		}
		const mapped = stepStagesById.get(wfStep.id);
		if (
			mapped?.containerId &&
			plan.hasExplicitStageTarget &&
			plan.evictedContainerIds?.has(mapped.containerId) &&
			wfStep.id.endsWith("::__entry")
		) {
			return wfStep.id;
		}
		if (
			mapped?.stageIds.some(
				(sid) => plan.evictedStages.has(sid) || !(sid in completedRec),
			)
		) {
			return wfStep.id;
		}
	}

	const lastStep = workflowSteps[workflowSteps.length - 1];
	if (!lastStep) {
		throw new CheckpointStateError(
			`Pipeline "${pipelineId}" compiled 0 workflow steps`,
		);
	}
	return lastStep.id;
}

/**
 * Inspects persisted VoltAgent durable workflow state for a run execution ID
 * without leaking `voltagent_memory_workflow_states` SQL outside `checkpoints/`.
 */
export async function inspectDurableReplayState(
	client: Pick<Client, "execute">,
	executionId: string | null | undefined,
): Promise<DurableReplayInspection> {
	const normalizedId =
		typeof executionId === "string" && executionId.length > 0
			? executionId
			: null;
	if (!normalizedId) {
		return {
			replayable: false,
			executionId: null,
			persistedStatus: null,
			reason: "No durable workflow state is recorded for this run",
		};
	}
	const table = await client.execute({
		sql: "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
		args: [WORKFLOW_STATES_TABLE],
	});
	if (table.rows.length === 0) {
		return {
			replayable: false,
			executionId: normalizedId,
			persistedStatus: null,
			reason: "No durable workflow state table is present",
		};
	}
	const state = await client.execute({
		sql: `SELECT status FROM ${WORKFLOW_STATES_TABLE} WHERE id = ?`,
		args: [normalizedId],
	});
	const row = state.rows[0];
	if (!row) {
		return {
			replayable: false,
			executionId: normalizedId,
			persistedStatus: null,
			reason: "No durable workflow state is recorded for this run",
		};
	}
	const persistedStatus =
		row.status === null || row.status === undefined ? null : String(row.status);
	if (persistedStatus === "running") {
		return {
			replayable: false,
			executionId: normalizedId,
			persistedStatus,
			reason:
				"The source execution is stopped or crashed; use Restart run for crash recovery instead of timeTravel",
		};
	}
	return {
		replayable: true,
		executionId: normalizedId,
		persistedStatus,
	};
}

export async function readDurableReplayState(
	client: Pick<Client, "execute">,
	run: Record<string, unknown>,
): Promise<DurableReplayState> {
	const executionId = run.workflow_execution_id
		? String(run.workflow_execution_id)
		: null;
	const inspection = await inspectDurableReplayState(client, executionId);
	if (inspection.persistedStatus === null) return "missing";
	return inspection.persistedStatus === "running" ? "running" : "terminal";
}

export const checkpointSurgery: CheckpointSurgeryPort = {
	applyStageEvictionToState,
	resolveReplayTargetStepId,
	hasHistoricalSnapshot,
};
