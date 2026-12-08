/**
 * Port contracts for VoltAgent durable checkpoint storage and stage-graph surgery.
 * Only `packages/runtime/src/checkpoints/*` touches `voltagent_memory_workflow_states`
 * or `metadata.__voltagent_restart_checkpoint`.
 */
import type { WorkflowStateEntry } from "@voltagent/core";

export interface DurableCompletedStageMeta {
	skipped?: boolean;
	refStepId?: string;
}

export interface TopLevelStepStageMapping {
	stepId: string;
	stageIds: string[];
	containerId?: string;
}

export interface StageCheckpointEvictionPlan {
	/** Stage IDs already completed (`done` or `skipped`) that must be preserved. */
	hydratedCompleted: Record<string, DurableCompletedStageMeta>;
	/** Transitive set of stage IDs evicted for replay. */
	evictedStages: ReadonlySet<string>;
	/** Explicit container IDs (`.andAll` / `.andPipeline`) evicted by `--stage`. */
	evictedContainerIds?: ReadonlySet<string>;
	/** Additional alias/leaf keys to delete from `completedStages`. */
	keysToDeleteFromCompleted?: ReadonlySet<string>;
	/** Whether an explicit `--stage` target was requested. */
	hasExplicitStageTarget?: boolean;
}

export interface DurableReplayInspection {
	replayable: boolean;
	executionId: string | null;
	persistedStatus: string | null;
	reason?: string;
}

export interface CheckpointSurgeryPort {
	/**
	 * Mutates a VoltAgent `WorkflowStateEntry` in memory before `timeTravel` replay:
	 * strips legacy embedded `.output` blobs, applies `hydratedCompleted`, deletes
	 * evicted stage keys across `completedStages` / `pendingCheckFailures` /
	 * `suspendedChildExecutions` / `autoResumedStages`, and coerces orphaned
	 * `status === "running"` checkpoints to `"cancelled"`.
	 */
	applyStageEvictionToState(
		sourceState: WorkflowStateEntry,
		plan: StageCheckpointEvictionPlan,
	): WorkflowStateEntry;

	/**
	 * Resolves the first top-level VoltAgent workflow step ID that either lacks
	 * a historical `step-complete` snapshot or contains an incomplete/evicted stage.
	 */
	resolveReplayTargetStepId(
		effectiveState: WorkflowStateEntry,
		workflowSteps: readonly { id: string }[],
		topLevelSteps: readonly TopLevelStepStageMapping[],
		plan: StageCheckpointEvictionPlan,
		pipelineId: string,
	): string;

	/** Checks whether a VoltAgent snapshot exists for `stepId` / `stepIndex`. */
	hasHistoricalSnapshot(
		sourceState: WorkflowStateEntry,
		stepId: string,
		stepIndex: number,
	): boolean;
}
