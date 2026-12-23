/**
 * Wire & IPC contracts for the v0.3.0 Unified Control Plane (`aqven controller`),
 * Central `LlmBroker`, Central `BatchController`, and Ephemeral Worker Pods.
 */
import {
	ORCHESTRATOR_DESIRED_STATES,
	ORCHESTRATOR_JOB_KINDS,
	ORCHESTRATOR_JOB_PHASES,
	PIPELINE_EXECUTION_MODES,
	PIPELINE_STAGE_STATUSES,
	STAGE_CHECK_POLICIES,
	type WorkerHeartbeatDirective,
} from "@aqven/db/enums";
import type {
	BatchRetryRequest,
	BatchRetryResult,
	BatchSyncRequest,
	BatchSyncResult,
	ControllerHealthSummary,
	ControllerLogsQuery,
	ControllerLogsResponse,
	ControllerReconcileCheckResult,
	HitlResumeRequest,
	OrchestratorJobSummary,
	PipelineRetryRequest,
	PipelineRetryResult,
} from "@aqven/shared";
import { z } from "zod";

export const policyOverrideWireSchema = z
	.object({
		concurrency: z.string().optional(),
		retry: z.string().optional(),
	})
	.strict();

export const probeRunJobSpecSchema = z
	.object({
		kind: z.literal("probe_run"),
		probeId: z.string().min(1),
		datasetRef: z.string().min(1),
		runKind: z.enum(["smoke", "full"]),
		limit: z.number().int().positive().optional(),
		only: z.array(z.string()).optional(),
		modelOverride: z.string().optional(),
		policyOverride: policyOverrideWireSchema.optional(),
		matrixId: z.string().optional(),
		variant: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
		force: z.boolean().optional(),
		skipSmokeGate: z.boolean().optional(),
		probesDir: z.string().optional(),
	})
	.strict();

export const matrixRunJobSpecSchema = z
	.object({
		kind: z.literal("matrix_run"),
		probeId: z.string().min(1),
		datasetRef: z.string().min(1),
		matrixId: z.string().min(1),
		repeats: z.number().int().min(2).max(100),
		parallelReps: z.number().int().min(1).max(16).default(1),
		modelOverride: z.string().optional(),
		policyOverride: policyOverrideWireSchema.optional(),
		variant: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
		force: z.boolean().optional(),
		probesDir: z.string().optional(),
	})
	.strict();

export const pipelineRunJobSpecSchema = z
	.object({
		kind: z.literal("pipeline_run"),
		pipelineId: z.string().min(1),
		datasetRef: z.string().min(1),
		runKind: z.enum(["smoke", "full"]),
		limit: z.number().int().positive().optional(),
		only: z.array(z.string()).optional(),
		batchMode: z.enum(["none", "attached", "detach"]).optional(),
		mode: z.enum(PIPELINE_EXECUTION_MODES).optional(),
		onCheckFail: z.enum(STAGE_CHECK_POLICIES).optional(),
		skipBreakpoints: z.boolean().optional(),
		resumePipelineRunId: z.string().min(1).optional(),
		fromPipelineRunId: z.string().min(1).optional(),
		filterStageId: z.string().min(1).optional(),
		filterReasonCode: z.string().min(1).optional(),
		filterStatus: z.enum(PIPELINE_STAGE_STATUSES).optional(),
		modelOverride: z.string().optional(),
		policyOverride: policyOverrideWireSchema.optional(),
		force: z.boolean().optional(),
		probesDir: z.string().optional(),
		pipelinesDir: z.string().optional(),
	})
	.strict();

export const pipelineItemStageJobSpecSchema = z
	.object({
		kind: z.literal("pipeline_item_stage"),
		pipelineRunId: z.string().min(1),
		pipelineId: z.string().min(1),
		datasetRef: z.string().min(1),
		runKind: z.enum(["smoke", "full"]),
		mode: z.enum(["initial_wave", "batch_resume", "orphan_recovery"]),
		itemKeys: z.array(z.string()).optional(),
		runIds: z.array(z.string()).optional(),
		batchEnabled: z.boolean().default(false),
		syncBypassRequestKeys: z.array(z.string()).optional(),
		modelOverride: z.string().optional(),
		policyOverride: policyOverrideWireSchema.optional(),
		probesDir: z.string().optional(),
		pipelinesDir: z.string().optional(),
	})
	.strict();

export const hitlResumeJobSpecSchema = z
	.object({
		kind: z.literal("hitl_resume"),
		targetType: z.enum(["run", "pipeline_run"]),
		targetId: z.string().min(1),
		action: z.string().optional(),
		resumeData: z.unknown().optional(),
		stageId: z.string().optional(),
		reasonCode: z.string().optional(),
		itemKeys: z.array(z.string()).optional(),
		stepId: z.string().optional(),
		modelOverride: z.string().optional(),
		probesDir: z.string().optional(),
		pipelinesDir: z.string().optional(),
	})
	.strict();

export const checkpointRetryJobSpecSchema = z
	.object({
		kind: z.literal("checkpoint_retry"),
		targetType: z.enum(["run_restart", "run_replay", "pipeline_retry"]),
		targetId: z.string().min(1),
		stepId: z.string().optional(),
		stageId: z.string().optional(),
		itemKeys: z.array(z.string()).optional(),
		forceDanger: z.boolean().optional(),
		modelOverride: z.string().optional(),
		policyOverride: policyOverrideWireSchema.optional(),
		probesDir: z.string().optional(),
		pipelinesDir: z.string().optional(),
	})
	.strict();

export const batchSyncJobSpecSchema = z
	.object({
		kind: z.literal("batch_sync"),
		pipelineRunId: z.string().optional(),
		batchJobId: z.string().optional(),
		resumeWaitingPipelines: z.boolean().optional(),
		probesDir: z.string().optional(),
		pipelinesDir: z.string().optional(),
	})
	.strict();

export const orchestratorJobSpecSchema = z.discriminatedUnion("kind", [
	probeRunJobSpecSchema,
	matrixRunJobSpecSchema,
	pipelineRunJobSpecSchema,
	pipelineItemStageJobSpecSchema,
	hitlResumeJobSpecSchema,
	checkpointRetryJobSpecSchema,
	batchSyncJobSpecSchema,
]);

export type OrchestratorJobSpec = z.infer<typeof orchestratorJobSpecSchema>;

export const orchestratorJobKindSchema = z.enum(ORCHESTRATOR_JOB_KINDS);
export const orchestratorDesiredStateSchema = z.enum(
	ORCHESTRATOR_DESIRED_STATES,
);
export const orchestratorJobPhaseSchema = z.enum(ORCHESTRATOR_JOB_PHASES);

/* ---------- Central LlmBroker RPC Frames ---------- */

export const llmAcquireRequestSchema = z
	.object({
		workerId: z.string().min(1),
		jobId: z.string().optional(),
		runId: z.string().optional(),
		routeKey: z.string().min(1),
		priority: z.number().int().optional(),
	})
	.strict();

export const llmAcquireResponseSchema = z
	.object({
		leaseId: z.string().min(1),
		queueWaitMs: z.number().nonnegative(),
		maxQuotaWaitMs: z.number().positive(),
	})
	.strict();

export const llmRateLimitRequestSchema = z
	.object({
		workerId: z.string().min(1),
		leaseId: z.string().optional(),
		routeKey: z.string().min(1),
		retryAfterMs: z.number().nonnegative().optional(),
		responseHeaders: z.record(z.string(), z.string()).optional(),
	})
	.strict();

export const llmReleaseRequestSchema = z
	.object({
		workerId: z.string().min(1),
		leaseId: z.string().min(1),
		routeKey: z.string().min(1),
		failureClass: z.string().optional(),
		responseHeaders: z.record(z.string(), z.string()).optional(),
	})
	.strict();

/* ---------- Worker Pod <-> Controller IPC Messages ---------- */

export type WorkerToControllerIpcMessage =
	| {
			type: "heartbeat";
			workerId: string;
			jobId: string;
			attemptSeq?: number;
			activeRunIds: string[];
			progressMade?: boolean;
			progressSeq?: number;
			mainThreadLagMs?: number;
			phaseHint?: string;
	  }
	| {
			type: "run_bound";
			workerId: string;
			jobId: string;
			attemptSeq?: number;
			runId?: string;
			pipelineRunId?: string;
			matrixId?: string;
	  }
	| {
			type: "completed";
			workerId: string;
			jobId: string;
			attemptSeq?: number;
			phase: "succeeded" | "waiting_batch" | "failed" | "cancelled";
			result?: unknown;
			error?: string;
			errorCode?: string;
			transientInfraError?: boolean;
	  };

export type ControllerToWorkerIpcMessage =
	| { type: "pause"; jobId: string; specGeneration?: number }
	| { type: "unpause"; jobId: string; specGeneration?: number }
	| { type: "abort"; jobId: string; reason?: string; specGeneration?: number };

export interface WorkerEventAck {
	ok: true;
	directive?: WorkerHeartbeatDirective;
	specGeneration?: number;
}

/* ---------- High-Level Controller Client Port ---------- */

export interface SubmitJobResult {
	jobId: string;
	job: OrchestratorJobSummary;
}

export interface JobEventFrame {
	type: "job_update" | "log" | "settled";
	job: OrchestratorJobSummary;
	message?: string;
}

export interface ControllerClientPort {
	health(): Promise<ControllerHealthSummary>;
	submitJob(
		spec: OrchestratorJobSpec,
		options?: { priority?: number; maxCrashes?: number; expectedHash?: string },
	): Promise<SubmitJobResult>;
	getJob(jobIdOrPrefix: string): Promise<OrchestratorJobSummary | null>;
	listJobs(filter?: {
		activeOnly?: boolean;
		runId?: string;
		pipelineRunId?: string;
		matrixId?: string;
	}): Promise<OrchestratorJobSummary[]>;
	setDesiredState(
		jobIdOrTargetId: string,
		desiredState: "running" | "paused" | "cancelled",
		options?: {
			byRunId?: boolean;
			byPipelineRunId?: boolean;
			byMatrixId?: boolean;
		},
	): Promise<{ updatedJobIds: string[] }>;
	retryJob?(jobIdOrPrefix: string): Promise<OrchestratorJobSummary>;
	waitForJob(
		jobId: string,
		options?: {
			signal?: AbortSignal;
			onEvent?: (frame: JobEventFrame) => void;
		},
	): Promise<OrchestratorJobSummary>;
	syncBatches(request?: BatchSyncRequest): Promise<BatchSyncResult>;
	retryBatch(
		batchJobId: string,
		request?: BatchRetryRequest,
	): Promise<BatchRetryResult>;
	cancelBatch(
		batchJobId: string,
		request?: import("@aqven/shared").BatchCancelRequest,
	): Promise<{
		batchJobId: string;
		status: string;
		fallbackToSync?: boolean;
		jobId?: string | null;
	}>;
	retryPipeline(
		pipelineRunId: string,
		request?: PipelineRetryRequest,
	): Promise<PipelineRetryResult>;
	resumeHitl(
		targetType: "run" | "pipeline_run",
		targetId: string,
		request: HitlResumeRequest,
	): Promise<{ matchedCount: number; status: string; resumedRunIds: string[] }>;
	getLogs(query?: ControllerLogsQuery): Promise<ControllerLogsResponse>;
	reconcileNow(): Promise<ControllerReconcileCheckResult>;
	shutdown(): Promise<void>;
}
