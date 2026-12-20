/**
 * Port contracts for unified SQLite repositories (`repositories/*`).
 * Eliminates duplicated SQL subqueries, unsafe `LIKE` prefix resolvers,
 * and divergent orphan-finalization / campaign-rollup paths.
 */
import type { PipelineRunStatus, RunKind, RunStatus } from "@aqven/db/enums";

export type ResolvableEntityKind =
	| "run"
	| "pipeline_run"
	| "batch_job"
	| "attempt"
	| "matrix"
	| "definition"
	| "golden_set"
	| "orchestrator_job";

export interface OrphanFinalizeOptions {
	reason: string;
	terminalStatus?: "error" | "aborted";
	autoRecovered?: boolean;
	nowMs?: number;
	unclaimedGraceMs?: number;
	forceLeaseTakeover?: boolean;
}

export interface OrphanFinalizeSummary {
	runId: string;
	previousStatus: string;
	terminalStatus: "error" | "aborted";
	closedAttemptCount: number;
	closedStepCount: number;
	closedStageCount: number;
	pipelineRunId: string | null;
}

export interface PipelineCampaignCounts {
	done: number;
	suspended: number;
	waitingBatch: number;
	waitingBarrier?: number;
	error: number;
	blocked: number;
	aborted: number;
	running: number;
}

export interface PipelineCampaignRollup {
	pipelineRunId: string;
	pipelineId: string;
	kind: RunKind;
	status: PipelineRunStatus;
	counts: PipelineCampaignCounts;
	costUsd: number;
	finishedAt: string | null;
}

export interface SmokeGateVerification {
	satisfied: boolean;
	smokeRunId: string | null;
	accepted: boolean;
	reviewer: string | null;
	acceptedAt: string | null;
	latestStatus: RunStatus | PipelineRunStatus | null;
}
