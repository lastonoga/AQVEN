import { AqvenStateError } from "@aqven/core";
import type {
	CheckStatus,
	PipelineBarrierErrorPolicy,
	PipelineBarrierMode,
	PipelineExecutionMode,
	PipelineNodeKind,
	PipelineRunStatus,
	PipelineStageBarrierMode,
	PipelineStageStatus,
	RunKind,
	StageCheckPolicy,
} from "@aqven/db";
import type { RunSuspensionSnapshot } from "@aqven/journal";
import type { DatasetRef } from "@aqven/patterns";
import type { z } from "zod";
import type { PollAndHydrateSummary } from "../batch-engine";
import type { BatchTransport } from "../batch-types";
import type { ProbeContractSnapshot } from "../contract-snapshot";
import type { createCachedEmbedder } from "../lifecycle";
import type {
	ProbeDefinition,
	ProbeEvaluateContext,
	ProbeRuntime,
	RunOptions,
	RunSummary,
} from "../runtime";
import type { CampaignWaveCoordinator } from "./wave-barrier";

export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface PipelineItem<TInput = unknown> {
	key: string;
	label?: string;
	input: TInput;
}

export interface PipelineExecutionConfig {
	/**
	 * - `"settle"` (default): run all items independently; suspended or blocked items
	 *   halt at their stage without interrupting healthy items.
	 * - `"fail_fast"`: stop launching new items as soon as any item errors or blocks.
	 * - `"auto"`: when a stage suspends, automatically apply `autoResumeData` once.
	 */
	mode?: PipelineExecutionMode;
	/** Default policy when any stage's `probe.evaluate` check fails (default: `"block"`). */
	onCheckFail?: StageCheckPolicy;
	/** Stop launching new items if any item enters `"suspended"`. */
	haltOnSuspend?: boolean;
	/** Default resume payload or callback applied automatically when `mode === "auto"`. */
	autoResumeData?:
		| unknown
		| ((
				suspension: RunSuspensionSnapshot,
				item: { key: string; label?: string },
		  ) => unknown | Promise<unknown>);
	/**
	 * Asynchronous Provider Batch execution mode for eligible non-tool stages:
	 * - `true` / `"auto"`: coalesce stage waves across items into batch jobs and poll until completion
	 * - `"detach"`: submit the first pending batch wave and park in `"waiting_batch"` (`0` idle CPU/RAM)
	 * - `false` (default): run all stages synchronously through `LlmQueue`
	 */
	batch?: boolean | "auto" | "detach";
	/**
	 * Inter-stage cohort barrier policy across items:
	 * - `"batch"` (default when batching is active): align all active items before opening each
	 *   downstream batch stage so multi-round upstream stragglers (e.g. round-2 critic items)
	 *   never fragment downstream batch waves or fall below `minBatchSize`.
	 * - `"all"`: align all active items before every probe stage.
	 * - `"none"`: allow fast items to advance into downstream batch stages without waiting for
	 *   sibling items still parked on upstream multi-round batch waves.
	 */
	stageBarrier?: PipelineStageBarrierMode;
}

export interface PipelineBarrierOptions<Id extends string = string> {
	id: Id;
	name?: string;
	/**
	 * - `"auto"` (default for `andBarrier`): wait for all active items to settle upstream stages
	 *   and converge here, then automatically release the full cohort together.
	 * - `"pause"` (default for `andBreakpoint`): wait for all active items to converge here, then
	 *   park the campaign at `$0` (`reasonCode: "breakpoint"`) until resumed via Studio or CLI.
	 */
	mode?: PipelineBarrierMode;
	/**
	 * Behavior when `mode === "auto"` and 1+ sibling items failed (`error` or `blocked`) upstream:
	 * - `"continue"` (default): release all healthy items that converged at the barrier.
	 * - `"pause"`: pause at `"breakpoint"` so failed upstream items can be inspected/retried first.
	 */
	onErrors?: PipelineBarrierErrorPolicy;
}

export interface PipelineProbeStageOptions {
	/** Enable or disable async batching for this specific probe stage (default: inherits pipeline batch mode). */
	batch?: boolean;
}

export type PipelineProbeOptions = PipelineProbeStageOptions;

export interface PipelineStepContext<
	TInitial = unknown,
	TCurrent = unknown,
	TSteps extends Record<string, unknown> = Record<never, never>,
> {
	data: TCurrent;
	initialInput: TInitial;
	steps: Readonly<TSteps>;
}

export type ProbeInputType<P> = P extends ProbeDefinition<
	infer TIn,
	infer _TOut
>
	? TIn
	: unknown;

export type ProbeResultType<P> = P extends ProbeDefinition<
	infer _TIn,
	infer TOut
>
	? TOut
	: unknown;

export type PipelineInputType<P> = P extends PipelineDefinition<
	infer TIn,
	infer _TOut
>
	? TIn
	: unknown;

export type PipelineResultType<P> = P extends PipelineDefinition<
	infer _TIn,
	infer TOut
>
	? TOut
	: unknown;

export type OptionalAdaptConfig<
	TInitial,
	TCurrent,
	TSteps extends Record<string, unknown>,
	TTargetInput,
> = [TCurrent] extends [TTargetInput]
	? {
			adapt?: (
				ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
			) => TTargetInput | Promise<TTargetInput>;
		}
	: {
			adapt: (
				ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
			) => TTargetInput | Promise<TTargetInput>;
		};

export type AndProbeOptions<
	TInitial,
	TCurrent,
	TSteps extends Record<string, unknown>,
	TTargetInput,
	Id extends string = string,
	HasWhen extends boolean = false,
> = {
	id?: Id;
	name?: string;
	onCheckFail?: StageCheckPolicy;
	batch?: boolean;
	when?: HasWhen extends true
		? (
				ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
			) => boolean | Promise<boolean>
		: undefined;
} & OptionalAdaptConfig<TInitial, TCurrent, TSteps, TTargetInput>;

export type BranchResultOf<B> = B extends PipelineChainBuilder<
	infer _Init,
	infer TOut,
	infer _Steps
>
	? TOut
	: unknown;

export interface PipelineChainBuilder<
	TInitial = unknown,
	TCurrent = unknown,
	TSteps extends Record<string, unknown> = Record<never, never>,
> {
	andProbe<
		// biome-ignore lint/suspicious/noExplicitAny: generic probe inference carrier
		P extends ProbeDefinition<any, any>,
		const Id extends string = P["id"],
	>(
		probe: P,
		...args: [TCurrent] extends [ProbeInputType<P>]
			? [
					options?: {
						id?: Id;
						name?: string;
						onCheckFail?: StageCheckPolicy;
						batch?: boolean;
						adapt?: (
							ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
						) => ProbeInputType<P> | Promise<ProbeInputType<P>>;
						when?: undefined;
					},
				]
			: [
					options: {
						id?: Id;
						name?: string;
						onCheckFail?: StageCheckPolicy;
						batch?: boolean;
						adapt: (
							ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
						) => ProbeInputType<P> | Promise<ProbeInputType<P>>;
						when?: undefined;
					},
				]
	): PipelineChainBuilder<
		TInitial,
		ProbeResultType<P>,
		TSteps & { [K in Id]: ProbeResultType<P> }
	>;

	andProbe<
		// biome-ignore lint/suspicious/noExplicitAny: generic probe inference carrier
		P extends ProbeDefinition<any, any>,
		const Id extends string = P["id"],
	>(
		probe: P,
		options: {
			id?: Id;
			name?: string;
			onCheckFail?: StageCheckPolicy;
			batch?: boolean;
			when: (
				ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
			) => boolean | Promise<boolean>;
		} & OptionalAdaptConfig<TInitial, TCurrent, TSteps, ProbeInputType<P>>,
	): PipelineChainBuilder<
		TInitial,
		ProbeResultType<P> | null,
		TSteps & { [K in Id]: ProbeResultType<P> | null }
	>;

	andPipeline<
		// biome-ignore lint/suspicious/noExplicitAny: generic sub-pipeline inference carrier
		Sub extends PipelineDefinition<any, any>,
		const Id extends string = Sub["id"],
	>(
		subPipeline: Sub,
		...args: [TCurrent] extends [PipelineInputType<Sub>]
			? [
					options?: {
						id?: Id;
						name?: string;
						onCheckFail?: StageCheckPolicy;
						adapt?: (
							ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
						) => PipelineInputType<Sub> | Promise<PipelineInputType<Sub>>;
						when?: undefined;
					},
				]
			: [
					options: {
						id?: Id;
						name?: string;
						onCheckFail?: StageCheckPolicy;
						adapt: (
							ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
						) => PipelineInputType<Sub> | Promise<PipelineInputType<Sub>>;
						when?: undefined;
					},
				]
	): PipelineChainBuilder<
		TInitial,
		PipelineResultType<Sub>,
		TSteps & { [K in Id]: PipelineResultType<Sub> }
	>;

	andPipeline<
		// biome-ignore lint/suspicious/noExplicitAny: generic sub-pipeline inference carrier
		Sub extends PipelineDefinition<any, any>,
		const Id extends string = Sub["id"],
	>(
		subPipeline: Sub,
		options: {
			id?: Id;
			name?: string;
			onCheckFail?: StageCheckPolicy;
			when: (
				ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
			) => boolean | Promise<boolean>;
		} & OptionalAdaptConfig<TInitial, TCurrent, TSteps, PipelineInputType<Sub>>,
	): PipelineChainBuilder<
		TInitial,
		PipelineResultType<Sub> | null,
		TSteps & { [K in Id]: PipelineResultType<Sub> | null }
	>;

	andAll<
		const Id extends string,
		Branches extends Record<
			string,
			(
				sub: PipelineChainBuilder<TInitial, TCurrent, TSteps>,
				// biome-ignore lint/suspicious/noExplicitAny: sub-chain variance
			) => PipelineChainBuilder<TInitial, any, any>
		>,
	>(config: {
		id: Id;
		name?: string;
		branches: Branches;
	}): PipelineChainBuilder<
		TInitial,
		{ [K in keyof Branches]: BranchResultOf<ReturnType<Branches[K]>> },
		TSteps & {
			[P in Id]: {
				[K in keyof Branches]: BranchResultOf<ReturnType<Branches[K]>>;
			};
		}
	>;

	andThen<const Id extends string, TNext>(config: {
		id: Id;
		name?: string;
		execute: (
			ctx: PipelineStepContext<TInitial, TCurrent, TSteps>,
		) => TNext | Promise<TNext>;
	}): PipelineChainBuilder<TInitial, TNext, TSteps & { [K in Id]: TNext }>;

	andBarrier<const Id extends string>(
		config: PipelineBarrierOptions<Id>,
	): PipelineChainBuilder<TInitial, TCurrent, TSteps & { [K in Id]: TCurrent }>;

	andBreakpoint<const Id extends string>(
		config: Omit<PipelineBarrierOptions<Id>, "mode">,
	): PipelineChainBuilder<TInitial, TCurrent, TSteps & { [K in Id]: TCurrent }>;
}

export interface PipelineGraphNode {
	id: string;
	kind: PipelineNodeKind;
	label: string;
	probeId?: string;
	pipelineId?: string;
	parentPipelineStageId?: string;
	branchGroup?: string;
	branchKey?: string;
	conditional?: boolean;
	onCheckFail?: StageCheckPolicy;
	batch?: boolean;
	barrierMode?: PipelineBarrierMode;
	onErrors?: PipelineBarrierErrorPolicy;
	dependsOn: string[];
	contract?: ProbeContractSnapshot;
}

export interface PipelineGraphEdge {
	from: string;
	to: string;
	conditional?: boolean;
}

export interface PipelineGraph {
	nodes: PipelineGraphNode[];
	edges: PipelineGraphEdge[];
}

export type InternalStageOp =
	| {
			op: "probe";
			id: string;
			name?: string;
			probe: ProbeDefinition;
			adapt?: (ctx: PipelineStepContext) => unknown | Promise<unknown>;
			when?: (ctx: PipelineStepContext) => boolean | Promise<boolean>;
			onCheckFail?: StageCheckPolicy;
			batch?: boolean;
	  }
	| {
			op: "pipeline";
			id: string;
			name?: string;
			pipeline: PipelineDefinition;
			adapt?: (ctx: PipelineStepContext) => unknown | Promise<unknown>;
			when?: (ctx: PipelineStepContext) => boolean | Promise<boolean>;
			onCheckFail?: StageCheckPolicy;
	  }
	| {
			op: "all";
			id: string;
			name?: string;
			branches: Record<string, InternalStageOp[]>;
	  }
	| {
			op: "step";
			id: string;
			name?: string;
			execute: (ctx: PipelineStepContext) => unknown | Promise<unknown>;
	  }
	| {
			op: "barrier";
			id: string;
			name?: string;
			mode: PipelineBarrierMode;
			onErrors: PipelineBarrierErrorPolicy;
	  };

export interface PipelineDefinition<TInput = unknown, TResult = unknown> {
	readonly __pipelineTypes?: {
		readonly input: TInput;
		readonly result: TResult;
	};
	id: string;
	name?: string;
	version: number | string;
	description?: string;
	sourceHash?: string;
	input?: z.ZodType<TInput>;
	result?: z.ZodType<TResult>;
	prepareInput?: (ref: DatasetRef) => Promise<TInput>;
	prepareItems?: (ref: DatasetRef) => Promise<PipelineItem<TInput>[]>;
	execution?: PipelineExecutionConfig;
	stages: InternalStageOp[];
	graph: PipelineGraph;
	evaluate?: (ctx: ProbeEvaluateContext) => Promise<void>;
}

export class StageBlockedError extends AqvenStateError {
	readonly stageId: string;
	readonly failedChecks: string[];

	constructor(stageId: string, failedChecks: string[], detail?: string) {
		super(
			detail ??
				`Pipeline halted at stage "${stageId}": failed checks [${failedChecks.join(", ")}]`,
			{ code: "stage_blocked" },
		);
		this.name = "StageBlockedError";
		this.stageId = stageId;
		this.failedChecks = failedChecks;
	}
}

export interface PipelineValidationDiagnostic {
	code: string;
	severity: "error" | "warning";
	stageId?: string;
	message: string;
}

export interface PipelineValidationResult {
	pipelineId: string;
	valid: boolean;
	stageCount: number;
	diagnostics: PipelineValidationDiagnostic[];
}

export interface DurableCompletedStageMeta {
	skipped?: boolean;
	refStepId?: string;
	/** Legacy pre-lazy checkpoints only; stripped on write. */
	output?: unknown;
}

export interface DurablePendingCheckFailure {
	/** Legacy pre-lazy checkpoints only; new writes store `${stageId}::__pending_output` artifact. */
	stageOutput?: unknown;
	stageChecks: Array<{ name: string; status: CheckStatus; details?: unknown }>;
	stageMetrics: Record<string, unknown>;
	durationMs: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
}

export interface DurablePipelineItemState {
	completedStages?: Record<string, DurableCompletedStageMeta>;
	pendingCheckFailures?: Record<string, DurablePendingCheckFailure>;
	suspendedChildExecutions?: Record<
		string,
		{ childWorkflowId: string; childExecutionId: string }
	>;
	autoResumedStages?: Record<string, boolean>;
}

export interface StageWaveItemInfo {
	runId: string;
	itemKey: string;
	probeId: string;
}

export type WavePassDirective = "done" | "next_wave" | "detach";

export interface StageRunnerContext {
	runtime: ProbeRuntime;
	pipeline: PipelineDefinition;
	pipelineRunId: string;
	datasetRef: string;
	kind: RunKind;
	itemsTotal?: number;
	skipBreakpoints?: boolean;
	itemKey: string;
	itemLabel?: string;
	itemToken?: string;
	itemMetaByRunId?: ReadonlyMap<
		string,
		{ itemKey: string; itemLabel?: string }
	>;
	waveCoordinator?: CampaignWaveCoordinator;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
	evaluateEmbedder?: ReturnType<typeof createCachedEmbedder>;
}

export interface RunPipelineOptions {
	datasetRef: string;
	kind: RunKind;
	limit?: number;
	only?: string[];
	force?: boolean;
	mode?: PipelineExecutionMode;
	onCheckFail?: StageCheckPolicy;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
	/** Override `execution.stageBarrier` for this run (`"batch" | "all" | "none"`). */
	stageBarrier?: PipelineStageBarrierMode;
	/** Treat `"pause"` breakpoints as `"auto"` barriers for unattended execution. */
	skipBreakpoints?: boolean;
	/** Enable async batch execution (`true`) or detach after submitting the first wave (`"detach"`). */
	batch?: boolean | "detach";
	/** Optional explicit `BatchTransport` override (e.g. `$0` `createMockBatchTransport()` in tests/selftests). */
	batchTransportOverride?: BatchTransport;
	/** Re-run subset of items from a previous `pipelineRunId` matching optional stage/reason/status filters. */
	fromPipelineRunId?: string;
	/** Resume an existing interrupted `pipelineRunId` in place (recovering unfinished items from checkpoints and running remaining unstarted items into the same campaign). */
	resumePipelineRunId?: string;
	filterStageId?: string;
	filterReasonCode?: string;
	filterStatus?: PipelineStageStatus | "suspended" | "error" | "blocked";
}

export interface PipelineCampaignItemSummary {
	itemKey: string;
	itemLabel: string;
	runId: string;
	status: RunSummary["status"];
	error?: string;
	suspension?: RunSuspensionSnapshot;
}

export interface PipelineRunSummary {
	pipelineRunId: string;
	pipelineId: string;
	pipelineHash: string;
	status: PipelineRunStatus;
	mode: PipelineExecutionMode;
	onCheckFail: StageCheckPolicy;
	itemsTotal: number;
	counts: {
		done: number;
		waitingBatch?: number;
		waitingBarrier?: number;
		suspended: number;
		error: number;
		aborted: number;
		running: number;
	};
	items: PipelineCampaignItemSummary[];
}

export type PipelineCampaignSummary = PipelineRunSummary;

export interface ResumePipelineHitlOptions {
	pipelineRunId: string;
	action?: string;
	resumeData?: unknown;
	stageId?: string;
	reasonCode?: string;
	itemKeys?: string[];
	batch?: boolean | "detach";
	batchTransportOverride?: BatchTransport;
	skipBreakpoints?: boolean;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface ResumePipelineHitlSummary {
	pipelineRunId: string;
	pipelineId: string;
	matchedCount: number;
	status: PipelineRunStatus;
	counts: PipelineRunSummary["counts"];
	resumedItems: PipelineCampaignItemSummary[];
}

export interface RetryPipelineRunOptions {
	pipelineRunId: string;
	stageId?: string;
	itemKeys?: string[];
	forceDanger?: boolean;
	batch?: boolean | "detach";
	batchTransportOverride?: BatchTransport;
	skipBreakpoints?: boolean;
	/** Internal flag used by `runPipeline({ resumePipelineRunId })` to defer barrier release until unstarted items catch up. */
	deferBarrierRelease?: boolean;
	unclaimedGraceMs?: number;
	modelOverride?: string;
	policyOverride?: RunOptions["policyOverride"];
}

export interface RetryPipelineRunSummary {
	pipelineRunId: string;
	pipelineId: string;
	matchedCount: number;
	status: PipelineRunStatus;
	counts: PipelineRunSummary["counts"];
	costUsd: number;
	retriedItems: PipelineCampaignItemSummary[];
}

export interface PipelineSelfTestReport {
	pipelineId: string;
	passed: boolean;
	pipelineRunId: string;
	status: PipelineRunStatus;
	stageCount: number;
	items: PipelineCampaignItemSummary[];
	issues: string[];
}

export interface LoadedPipeline {
	definition: PipelineDefinition;
	dir: string;
}

export interface PipelineLoadError {
	dir: string;
	error: string;
}

export interface DiscoveredPipelines {
	pipelines: Map<string, LoadedPipeline>;
	errors: PipelineLoadError[];
}

export type PipelineLookupInput =
	| ReadonlyMap<string, PipelineDefinition | LoadedPipeline>
	| Readonly<Record<string, PipelineDefinition | LoadedPipeline>>
	| ReadonlyArray<PipelineDefinition | LoadedPipeline>;

export interface SyncPipelineBatchesOptions {
	pipelineRunId?: string;
	batchJobId?: string;
	resumeWaitingPipelines?: boolean;
	skipBreakpoints?: boolean;
	probesDir?: string;
	batchTransportOverride?: BatchTransport;
	signal?: AbortSignal;
}

export interface BatchSyncPipelineOutcome {
	pipelineRunId: string;
	pipelineId: string;
	status: PipelineRunStatus;
	resumedItemsCount: number;
	counts: PipelineRunSummary["counts"];
	costUsd: number;
}

export interface BatchSyncResult extends PollAndHydrateSummary {
	resumedPipelines: BatchSyncPipelineOutcome[];
}
