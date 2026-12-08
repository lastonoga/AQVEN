import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	contentHash,
	currentScope,
	resolvePolicy,
	withScope,
} from "@aqven/core";
import type {
	CheckStatus,
	PipelineExecutionMode,
	PipelineNodeKind,
	PipelineRunStatus,
	PipelineStageStatus,
	RunKind,
	StageCheckPolicy,
} from "@aqven/db";
import {
	PIPELINE_EXECUTION_MODES,
	STAGE_CHECK_POLICIES,
} from "@aqven/db/enums";
import type {
	AttemptStatus,
	Journal,
	RunSuspensionSnapshot,
} from "@aqven/journal";
import {
	type DatasetRef,
	createStepSuspendController,
	createWorkflowChain,
	defineWorkflow,
	isWorkflowControlSignal,
} from "@aqven/patterns";
import { WorkflowRegistry, type WorkflowStateEntry } from "@voltagent/core";
import { z } from "zod";
import {
	type BatchStageContext,
	BatchWaveCollector,
	type PollAndHydrateSummary,
	createBatchStageContext,
	createMockBatchTransport,
	hasUnrecoveredFailedBatchItems,
	isBatchPendingSignal,
	pollAndHydrateBatchJobs,
	withBatchStageContext,
} from "./batch-engine";
import type { AqvenBatchConfig, BatchTransport } from "./batch-types";
import { inspectZodMediaFields } from "./batch-validate";
import { resolveProbeEvaluate } from "./builder";
import type { createBoundCheck } from "./checks";
import type { EvaluateComponents } from "./components";
import {
	loadAqvenConfig,
	projectEmbedderOf,
	resolveWorkflowMaxInFlight,
} from "./config";
import {
	type ProbeContractSnapshot,
	probeContractSnapshot,
} from "./contract-snapshot";
import { createCachedEmbedder } from "./lifecycle";
import type { createBoundMetric } from "./metrics";
import {
	type OperatorGuidance,
	withOperatorGuidance,
} from "./operator-guidance";
import {
	computeProbeSourceHash,
	isProbeIgnoredSourceDir,
	isProbeRuntimeSourceFile,
} from "./registry";
import {
	finalizeOrphanedPipelineItemRuns,
	inspectPipelineRunningLeases,
} from "./restart-lease";
import {
	type ProbeDefinition,
	type ProbeEvaluateContext,
	type ProbeRuntime,
	type RunOptions,
	type RunSummary,
	SmokeGateError,
	createProbeRuntime,
} from "./runtime";
import { createMockEmbedder, createMockModel } from "./selftest/mock-model";
import { isRateLimitError } from "./stability-pool";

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
}

export interface PipelineProbeStageOptions {
	/** Enable or disable async batching for this specific probe stage (default: inherits pipeline batch mode). */
	batch?: boolean;
}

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

type OptionalAdaptConfig<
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

class StageChainRecordingBuilder {
	readonly ops: InternalStageOp[] = [];

	andProbe(
		probe: ProbeDefinition,
		options?: {
			id?: string;
			name?: string;
			onCheckFail?: StageCheckPolicy;
			batch?: boolean;
			adapt?: (ctx: PipelineStepContext) => unknown | Promise<unknown>;
			when?: (ctx: PipelineStepContext) => boolean | Promise<boolean>;
		},
	): this {
		this.ops.push({
			op: "probe",
			id: options?.id ?? probe.id,
			name: options?.name,
			probe,
			adapt: options?.adapt,
			when: options?.when,
			onCheckFail: options?.onCheckFail,
			...(options?.batch !== undefined ? { batch: options.batch } : {}),
		});
		return this;
	}

	andPipeline(
		pipeline: PipelineDefinition,
		options?: {
			id?: string;
			name?: string;
			onCheckFail?: StageCheckPolicy;
			adapt?: (ctx: PipelineStepContext) => unknown | Promise<unknown>;
			when?: (ctx: PipelineStepContext) => boolean | Promise<boolean>;
		},
	): this {
		this.ops.push({
			op: "pipeline",
			id: options?.id ?? pipeline.id,
			name: options?.name,
			pipeline,
			adapt: options?.adapt,
			when: options?.when,
			onCheckFail: options?.onCheckFail,
		});
		return this;
	}

	andAll(config: {
		id: string;
		name?: string;
		branches: Record<
			string,
			(sub: StageChainRecordingBuilder) => StageChainRecordingBuilder
		>;
	}): this {
		const recordedBranches: Record<string, InternalStageOp[]> = {};
		for (const [branchKey, buildBranch] of Object.entries(config.branches)) {
			const sub = new StageChainRecordingBuilder();
			buildBranch(sub);
			recordedBranches[branchKey] = sub.ops;
		}
		this.ops.push({
			op: "all",
			id: config.id,
			name: config.name,
			branches: recordedBranches,
		});
		return this;
	}

	andThen(config: {
		id: string;
		name?: string;
		execute: (ctx: PipelineStepContext) => unknown | Promise<unknown>;
	}): this {
		this.ops.push({
			op: "step",
			id: config.id,
			name: config.name,
			execute: config.execute,
		});
		return this;
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Compile recorded stage operations into a static, topologically ordered DAG. */
export function buildPipelineGraph(
	ops: readonly InternalStageOp[],
	defaultOnCheckFail: StageCheckPolicy = "block",
): PipelineGraph {
	const nodes: PipelineGraphNode[] = [];
	const edges: PipelineGraphEdge[] = [];

	const walk = (
		sequence: readonly InternalStageOp[],
		incoming: string[],
		meta?: {
			prefix?: string;
			parentPipelineStageId?: string;
			branchGroup?: string;
			branchKey?: string;
			inheritedCheckPolicy?: StageCheckPolicy;
		},
	): string[] => {
		let frontier = [...incoming];
		const prefix = meta?.prefix ? `${meta.prefix}/` : "";
		const inheritedPolicy = meta?.inheritedCheckPolicy ?? defaultOnCheckFail;

		for (const item of sequence) {
			if (item.op === "probe") {
				const stageId = `${prefix}${item.id}`;
				const checkPolicy = item.onCheckFail ?? inheritedPolicy;
				const contract = probeContractSnapshot(item.probe);
				nodes.push({
					id: stageId,
					kind: "probe",
					label: item.name ?? item.id,
					probeId: item.probe.id,
					...(meta?.parentPipelineStageId
						? { parentPipelineStageId: meta.parentPipelineStageId }
						: {}),
					...(meta?.branchGroup ? { branchGroup: meta.branchGroup } : {}),
					...(meta?.branchKey ? { branchKey: meta.branchKey } : {}),
					...(item.when ? { conditional: true } : {}),
					...(item.batch !== undefined ? { batch: item.batch } : {}),
					onCheckFail: checkPolicy,
					dependsOn: [...frontier],
					...(contract ? { contract } : {}),
				});
				for (const from of frontier) {
					edges.push({
						from,
						to: stageId,
						...(item.when ? { conditional: true } : {}),
					});
				}
				frontier = [stageId];
				continue;
			}

			if (item.op === "pipeline") {
				const stageId = `${prefix}${item.id}`;
				const checkPolicy = item.onCheckFail ?? inheritedPolicy;
				if (item.pipeline.stages.length === 0) {
					nodes.push({
						id: stageId,
						kind: "pipeline",
						label: item.name ?? item.id,
						pipelineId: item.pipeline.id,
						...(meta?.parentPipelineStageId
							? { parentPipelineStageId: meta.parentPipelineStageId }
							: {}),
						...(meta?.branchGroup ? { branchGroup: meta.branchGroup } : {}),
						...(meta?.branchKey ? { branchKey: meta.branchKey } : {}),
						...(item.when ? { conditional: true } : {}),
						onCheckFail: checkPolicy,
						dependsOn: [...frontier],
					});
					for (const from of frontier) {
						edges.push({
							from,
							to: stageId,
							...(item.when ? { conditional: true } : {}),
						});
					}
					frontier = [stageId];
				} else {
					frontier = walk(item.pipeline.stages, frontier, {
						prefix: stageId,
						parentPipelineStageId: stageId,
						branchGroup: meta?.branchGroup,
						branchKey: meta?.branchKey,
						inheritedCheckPolicy: checkPolicy,
					});
				}
				continue;
			}

			if (item.op === "all") {
				const groupName = `${prefix}${item.id}`;
				const branchExits: string[] = [];
				for (const [branchKey, branchOps] of Object.entries(item.branches)) {
					if (branchOps.length === 0) continue;
					const exits = walk(branchOps, frontier, {
						prefix: meta?.prefix,
						parentPipelineStageId: meta?.parentPipelineStageId,
						branchGroup: groupName,
						branchKey,
						inheritedCheckPolicy: inheritedPolicy,
					});
					branchExits.push(...exits);
				}
				if (branchExits.length > 0) {
					frontier = branchExits;
				}
				continue;
			}

			if (item.op === "step") {
				const stageId = `${prefix}${item.id}`;
				nodes.push({
					id: stageId,
					kind: "step",
					label: item.name ?? item.id,
					...(meta?.parentPipelineStageId
						? { parentPipelineStageId: meta.parentPipelineStageId }
						: {}),
					...(meta?.branchGroup ? { branchGroup: meta.branchGroup } : {}),
					...(meta?.branchKey ? { branchKey: meta.branchKey } : {}),
					dependsOn: [...frontier],
				});
				for (const from of frontier) {
					edges.push({ from, to: stageId });
				}
				frontier = [stageId];
			}
		}

		return frontier;
	};

	walk(ops, []);
	return { nodes, edges };
}

/**
 * Define a first-class, composable multi-probe `Pipeline`.
 *
 * Connects verified `Probe`s (and nested `Pipeline`s) into a typed DAG while
 * automatically running and persisting every stage probe's `probe.evaluate`
 * (`checks` + `metrics`), enforcing `onCheckFail` (`"block" | "continue" | "suspend"`),
 * and supporting VoltAgent HITL `suspend`/`resume` across multi-item campaigns.
 */
export function definePipeline<
	TInputSchema extends z.ZodTypeAny = z.ZodUnknown,
	TResult = unknown,
	TSteps extends Record<string, unknown> = Record<never, never>,
	TResultSchema extends z.ZodTypeAny | undefined = undefined,
>(config: {
	id: string;
	name?: string;
	version: number | string;
	description?: string;
	input?: TInputSchema;
	result?: TResultSchema;
	prepareInput?: (ref: DatasetRef) => Promise<z.infer<TInputSchema>>;
	prepareItems?: (
		ref: DatasetRef,
	) => Promise<PipelineItem<z.infer<TInputSchema>>[]>;
	execution?: PipelineExecutionConfig;
	build: (ctx: {
		chain: PipelineChainBuilder<
			z.infer<TInputSchema>,
			z.infer<TInputSchema>,
			Record<never, never>
		>;
	}) => PipelineChainBuilder<z.infer<TInputSchema>, TResult, TSteps>;
	evaluate?:
		| ((
				ctx: ProbeEvaluateContext & {
					check: ReturnType<typeof createBoundCheck>;
					metric: ReturnType<typeof createBoundMetric>;
				},
		  ) =>
				| Promise<void>
				| Promise<
						EvaluateComponents<
							TResultSchema extends z.ZodTypeAny
								? z.infer<TResultSchema>
								: TResult,
							z.infer<TInputSchema>
						>
				  >
				| EvaluateComponents<
						TResultSchema extends z.ZodTypeAny
							? z.infer<TResultSchema>
							: TResult,
						z.infer<TInputSchema>
				  >)
		| EvaluateComponents<
				TResultSchema extends z.ZodTypeAny ? z.infer<TResultSchema> : TResult,
				z.infer<TInputSchema>
		  >;
}): PipelineDefinition<
	z.infer<TInputSchema>,
	TResultSchema extends z.ZodTypeAny ? z.infer<TResultSchema> : TResult
> {
	if (!config.id || typeof config.id !== "string") {
		throw new Error("definePipeline requires a non-empty string `id`");
	}
	const recorder = new StageChainRecordingBuilder();
	config.build({
		chain: recorder as unknown as PipelineChainBuilder<
			z.infer<TInputSchema>,
			z.infer<TInputSchema>,
			Record<never, never>
		>,
	});
	const defaultPolicy = config.execution?.onCheckFail ?? "block";
	const graph = buildPipelineGraph(recorder.ops, defaultPolicy);
	return {
		id: config.id,
		...(config.name ? { name: config.name } : {}),
		version: config.version,
		...(config.description ? { description: config.description } : {}),
		...(config.input
			? { input: config.input as z.ZodType<z.infer<TInputSchema>> }
			: {}),
		...(config.result
			? {
					result: config.result as unknown as z.ZodType<
						TResultSchema extends z.ZodTypeAny
							? z.infer<TResultSchema>
							: TResult
					>,
				}
			: {}),
		...(config.prepareInput ? { prepareInput: config.prepareInput } : {}),
		...(config.prepareItems ? { prepareItems: config.prepareItems } : {}),
		...(config.execution ? { execution: config.execution } : {}),
		stages: recorder.ops,
		graph,
		...(config.evaluate
			? {
					evaluate: resolveProbeEvaluate(config.evaluate as never),
				}
			: {}),
	};
}

export class StageBlockedError extends Error {
	readonly stageId: string;
	readonly failedChecks: string[];

	constructor(stageId: string, failedChecks: string[], detail?: string) {
		super(
			detail ??
				`Pipeline halted at stage "${stageId}": failed checks [${failedChecks.join(", ")}]`,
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

/** `$0` structural & contract validator for a `PipelineDefinition`. */
export function validatePipelineDefinition(
	pipeline: PipelineDefinition,
): PipelineValidationResult {
	const diagnostics: PipelineValidationDiagnostic[] = [];
	if (!pipeline.id.trim()) {
		diagnostics.push({
			code: "PIPELINE_EMPTY_ID",
			severity: "error",
			message: "Pipeline id must be non-empty",
		});
	}
	if (pipeline.stages.length === 0 || pipeline.graph.nodes.length === 0) {
		diagnostics.push({
			code: "PIPELINE_NO_STAGES",
			severity: "error",
			message: `Pipeline "${pipeline.id}" has zero stages`,
		});
	}
	if (
		pipeline.execution?.mode !== undefined &&
		!PIPELINE_EXECUTION_MODES.includes(pipeline.execution.mode)
	) {
		diagnostics.push({
			code: "PIPELINE_INVALID_MODE",
			severity: "error",
			message: `Unsupported execution.mode "${String(pipeline.execution.mode)}"`,
		});
	}
	if (
		pipeline.execution?.onCheckFail !== undefined &&
		!STAGE_CHECK_POLICIES.includes(pipeline.execution.onCheckFail)
	) {
		diagnostics.push({
			code: "PIPELINE_INVALID_CHECK_POLICY",
			severity: "error",
			message: `Unsupported execution.onCheckFail "${String(pipeline.execution.onCheckFail)}"`,
		});
	}
	const seenIds = new Set<string>();
	for (const node of pipeline.graph.nodes) {
		if (seenIds.has(node.id)) {
			diagnostics.push({
				code: "PIPELINE_DUPLICATE_STAGE_ID",
				severity: "error",
				stageId: node.id,
				message: `Duplicate stage id "${node.id}" in pipeline "${pipeline.id}"; pass explicit { id } to disambiguate repeated probes`,
			});
		}
		seenIds.add(node.id);
	}
	if (pipeline.result) {
		for (const field of inspectZodMediaFields(pipeline.result)) {
			if (field.source === "base64" || field.source === "inline") {
				diagnostics.push({
					code: "PIPELINE_OUTPUT_INLINE_MEDIA_FORBIDDEN",
					severity: "error",
					message: `Pipeline "${pipeline.id}" result schema field "${field.path}" embeds inline binary/base64 media (${field.mediaType}); pass mediaPath() or mediaUrl() references instead`,
				});
			}
		}
	}
	const checkOps = (ops: readonly InternalStageOp[], prefix = "") => {
		for (const op of ops) {
			const stageId = prefix ? `${prefix}/${op.id}` : op.id;
			if (op.op === "probe") {
				if (!op.probe.workflow && typeof op.probe.build !== "function") {
					diagnostics.push({
						code: "PIPELINE_STAGE_MISSING_WORKFLOW",
						severity: "error",
						stageId,
						message: `Stage "${stageId}" references probe "${op.probe.id}" without workflow or build()`,
					});
				}
				const stageWf = op.probe.workflow as
					| {
							result?: unknown;
							suspendSchema?: unknown;
							resumeSchema?: unknown;
					  }
					| undefined;
				for (const [label, schema] of [
					["result", stageWf?.result],
					["suspendSchema", stageWf?.suspendSchema],
					["resumeSchema", stageWf?.resumeSchema],
				] as const) {
					if (!schema) continue;
					for (const field of inspectZodMediaFields(schema)) {
						if (field.source === "base64" || field.source === "inline") {
							diagnostics.push({
								code: "PIPELINE_STAGE_OUTPUT_INLINE_MEDIA_FORBIDDEN",
								severity: "error",
								stageId,
								message: `Stage "${stageId}" (probe "${op.probe.id}") ${label} field "${field.path}" embeds inline binary/base64 media (${field.mediaType}); persist media on disk/blobs and pass mediaPath() or mediaUrl() references instead`,
							});
						}
					}
				}
				if (!op.probe.evaluate) {
					diagnostics.push({
						code: "PIPELINE_STAGE_NO_EVALUATE",
						severity: "warning",
						stageId,
						message: `Stage "${stageId}" (probe "${op.probe.id}") has no evaluate checks/metrics`,
					});
				}
			} else if (op.op === "pipeline") {
				checkOps(op.pipeline.stages, stageId);
			} else if (op.op === "all") {
				if (Object.keys(op.branches).length === 0) {
					diagnostics.push({
						code: "PIPELINE_EMPTY_AND_ALL",
						severity: "error",
						stageId,
						message: `andAll "${stageId}" declares zero branches`,
					});
				}
				for (const branchOps of Object.values(op.branches)) {
					checkOps(branchOps, prefix);
				}
			}
		}
	};
	checkOps(pipeline.stages);

	return {
		pipelineId: pipeline.id,
		valid: !diagnostics.some((d) => d.severity === "error"),
		stageCount: pipeline.graph.nodes.length,
		diagnostics,
	};
}

/** Collect all unique child probes referenced by a pipeline (recursively). */
export function collectPipelineProbes(
	pipeline: PipelineDefinition,
): ProbeDefinition[] {
	const map = new Map<string, ProbeDefinition>();
	const visit = (ops: readonly InternalStageOp[]) => {
		for (const op of ops) {
			if (op.op === "probe") {
				map.set(op.probe.id, op.probe);
			} else if (op.op === "pipeline") {
				visit(op.pipeline.stages);
			} else if (op.op === "all") {
				for (const branchOps of Object.values(op.branches)) {
					visit(branchOps);
				}
			}
		}
	};
	visit(pipeline.stages);
	return [...map.values()];
}

interface DurableCompletedStageMeta {
	skipped?: boolean;
	refStepId?: string;
	/** Legacy pre-lazy checkpoints only; stripped on write. */
	output?: unknown;
}

interface DurablePendingCheckFailure {
	/** Legacy pre-lazy checkpoints only; new writes store `${stageId}::__pending_output` artifact. */
	stageOutput?: unknown;
	stageChecks: Array<{ name: string; status: CheckStatus; details?: unknown }>;
	stageMetrics: Record<string, unknown>;
	durationMs: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
}

interface DurablePipelineItemState {
	completedStages?: Record<string, DurableCompletedStageMeta>;
	pendingCheckFailures?: Record<string, DurablePendingCheckFailure>;
	suspendedChildExecutions?: Record<
		string,
		{ childWorkflowId: string; childExecutionId: string }
	>;
	autoResumedStages?: Record<string, boolean>;
}

class LazyStepMissSignal {
	constructor(readonly stageKey: string) {}
}

function extractReferencedStepKeys(
	// biome-ignore lint/complexity/noBannedTypes: generic function source inspection
	fn: Function | undefined,
	knownKeys: Iterable<string>,
): string[] {
	if (!fn) return [];
	const src = Function.prototype.toString.call(fn);
	if (!/\bsteps\b/.test(src)) return [];
	const matched: string[] = [];
	for (const key of knownKeys) {
		if (src.includes(key)) {
			matched.push(key);
		}
	}
	return matched;
}

function stripLegacyCompletedOutputs(
	raw: Record<string, unknown> | undefined,
): Record<string, DurableCompletedStageMeta> {
	if (!isPlainRecord(raw)) return {};
	const clean: Record<string, DurableCompletedStageMeta> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (isPlainRecord(v)) {
			clean[k] = {
				skipped: Boolean(v.skipped),
				...(typeof v.refStepId === "string" ? { refStepId: v.refStepId } : {}),
			};
		}
	}
	return clean;
}

async function computeStageTelemetrySlice(
	runtime: ProbeRuntime,
	runId: string,
	afterAttemptSeq: number,
): Promise<{
	attempts: {
		total: number;
		ok: number;
		retried: number;
		error: number;
		runaway: number;
	};
	usage: { inputTokens: number; outputTokens: number; cost: number };
	retries: number;
}> {
	const rows = (
		await runtime.client.execute({
			sql: `SELECT status, finish_reason, usage_json
			      FROM attempts
			      WHERE run_id = ? AND attempt_seq > ?`,
			args: [runId, afterAttemptSeq],
		})
	).rows;
	let ok = 0;
	let retried = 0;
	let error = 0;
	let runaway = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cost = 0;
	for (const row of rows) {
		const status = String(row.status);
		if (status === "ok") ok += 1;
		else if (status === "retried") retried += 1;
		else if (status === "error") error += 1;
		if (row.finish_reason === "length") runaway += 1;
		if (row.usage_json) {
			try {
				const usage = JSON.parse(String(row.usage_json)) as Record<
					string,
					unknown
				>;
				if (typeof usage.inputTokens === "number")
					inputTokens += usage.inputTokens;
				if (typeof usage.outputTokens === "number")
					outputTokens += usage.outputTokens;
				const raw = usage.raw as { cost?: unknown } | undefined;
				if (raw && typeof raw.cost === "number") cost += raw.cost;
			} catch {
				// ignore malformed usage json
			}
		}
	}
	return {
		attempts: {
			total: rows.length,
			ok,
			retried,
			error,
			runaway,
		},
		usage: { inputTokens, outputTokens, cost },
		retries: retried,
	};
}

function createStageEvaluateJournal(
	baseJournal: Journal,
	stageId: string,
	telemetry: Awaited<ReturnType<typeof computeStageTelemetrySlice>>,
	capturedChecks: Array<{
		name: string;
		status: CheckStatus;
		details?: unknown;
	}>,
	capturedMetrics: Record<string, unknown>,
): Journal {
	return new Proxy(baseJournal, {
		get(target, prop, receiver) {
			if (prop === "addCheck") {
				return async (
					_runId: string,
					name: string,
					status: CheckStatus,
					details?: unknown,
				) => {
					capturedChecks.push({
						name,
						status,
						...(details !== undefined ? { details } : {}),
					});
				};
			}
			if (prop === "setMetric") {
				return async (_runId: string, name: string, value: unknown) => {
					capturedMetrics[name] = value;
				};
			}
			if (prop === "addArtifact") {
				return async (runId: string, name: string, value: unknown) => {
					try {
						await target.addArtifact(runId, `${stageId}::${name}`, value);
					} catch {
						// idempotent on HITL resume
					}
				};
			}
			if (prop === "runStats") {
				return async () => ({
					attempts: telemetry.attempts,
					usage: telemetry.usage,
				});
			}
			if (prop === "countAttempts") {
				return async (_runId: string, status: AttemptStatus) => {
					if (status === "ok") return telemetry.attempts.ok;
					if (status === "retried") return telemetry.attempts.retried;
					if (status === "error") return telemetry.attempts.error;
					return 0;
				};
			}
			if (prop === "countRetries") {
				return async () => telemetry.retries;
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function createBatchPassJournalProxy(
	baseJournal: Journal,
	batchCtx: BatchStageContext,
	passStepRowIds: string[],
): Journal {
	return new Proxy(baseJournal, {
		get(target, prop, receiver) {
			if (prop === "startStep") {
				return async (step: Parameters<Journal["startStep"]>[0]) => {
					const stepRowId = await target.startStep(step);
					passStepRowIds.push(stepRowId);
					batchCtx.tracker.onStepStart(stepRowId, step.parentStepRowId);
					return stepRowId;
				};
			}
			if (prop === "finishStep") {
				return async (
					stepRowId: string,
					status: Parameters<Journal["finishStep"]>[1],
					opts?: Parameters<Journal["finishStep"]>[2],
				) => {
					try {
						return await target.finishStep(stepRowId, status, opts);
					} finally {
						batchCtx.tracker.onStepFinish(stepRowId);
					}
				};
			}
			if (prop === "emit") {
				return async (runId: string, type: string, payload: unknown) => {
					if (
						type === "llm_retry" &&
						isPlainRecord(payload) &&
						typeof payload.stepRowId === "string" &&
						payload.stepRowId.length > 0
					) {
						batchCtx.repairedStepRowIds.add(payload.stepRowId);
					}
					return target.emit(runId, type, payload);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function cleanupTransientBatchPassSteps(
	runtime: ProbeRuntime,
	stepRowIds: readonly string[],
): Promise<void> {
	if (stepRowIds.length === 0) return;
	const placeholders = stepRowIds.map(() => "?").join(", ");
	await runtime.client.batch(
		[
			{
				sql: `DELETE FROM steps
				      WHERE step_row_id IN (${placeholders})
				        AND status != 'success'
				        AND NOT EXISTS (
				          SELECT 1 FROM attempts a WHERE a.step_row_id = steps.step_row_id
				        )`,
				args: [...stepRowIds],
			},
			{
				sql: `UPDATE steps
				      SET status = 'skipped', error = NULL
				      WHERE step_row_id IN (${placeholders})
				        AND status = 'error'`,
				args: [...stepRowIds],
			},
		],
		"write",
	);
}

interface StageWaveItemInfo {
	runId: string;
	itemKey: string;
	probeId: string;
}

type WavePassDirective = "done" | "next_wave" | "detach";

class StageWaveSession {
	readonly collector = new BatchWaveCollector();
	readonly mediaUrlCache = new Map<string, Promise<string>>();
	readonly syncBypassRequestKeys = new Set<string>();
	private readonly activeParticipants: Set<string>;
	private waveIndex = 1;
	private expectedInWave: number;
	private settledInWave = 0;
	private readonly waitingInWave = new Map<string, StageWaveItemInfo>();
	private waveResolvers: Array<(directive: WavePassDirective) => void> = [];
	private flushing = false;

	constructor(
		private readonly coordinator: CampaignWaveCoordinator,
		readonly stageId: string,
		participantTokens: readonly string[],
	) {
		this.activeParticipants = new Set(participantTokens);
		this.expectedInWave = this.activeParticipants.size;
	}

	beginItemPass(
		_itemToken: string,
		info: StageWaveItemInfo,
	): { waveIndex: number; batchCtx: BatchStageContext } {
		const { coordinator } = this;
		const batchCtx = createBatchStageContext({
			pipelineRunId: coordinator.options.pipelineRunId,
			pipelineId: coordinator.options.pipelineId,
			runId: info.runId,
			itemKey: info.itemKey,
			stageId: this.stageId,
			waveIndex: this.waveIndex,
			mode: "collect_or_execute",
			batchConfig: coordinator.options.batchConfig,
			transportOverride: coordinator.options.transportOverride,
			collector: this.collector,
			mediaUrlCache: this.mediaUrlCache,
			syncBypassRequestKeys: this.syncBypassRequestKeys,
		});
		return { waveIndex: this.waveIndex, batchCtx };
	}

	async completeItemPass(
		itemToken: string,
		outcome: "settled" | "needs_batch",
		info?: StageWaveItemInfo,
	): Promise<WavePassDirective> {
		if (!this.activeParticipants.has(itemToken)) {
			return "done";
		}
		if (outcome === "settled") {
			this.activeParticipants.delete(itemToken);
			this.settledInWave += 1;
			this.maybeFinalizeWave();
			return "done";
		}

		if (info) {
			this.waitingInWave.set(itemToken, info);
		}
		const waitPromise = new Promise<WavePassDirective>((resolve) => {
			this.waveResolvers.push(resolve);
		});
		this.settledInWave += 1;
		this.maybeFinalizeWave();
		return waitPromise;
	}

	removeParticipantOnAbort(itemToken: string): void {
		if (!this.activeParticipants.has(itemToken)) return;
		this.activeParticipants.delete(itemToken);
		if (!this.flushing) {
			this.expectedInWave = Math.max(
				this.settledInWave,
				this.expectedInWave - 1,
			);
			this.maybeFinalizeWave();
		}
	}

	private maybeFinalizeWave(): void {
		if (this.flushing) return;
		if (this.settledInWave < this.expectedInWave) return;

		if (this.waitingInWave.size === 0) {
			const resolvers = this.waveResolvers;
			this.waveResolvers = [];
			for (const resolve of resolvers) resolve("done");
			return;
		}

		this.flushing = true;
		void this.flushAndAdvanceWave();
	}

	private async flushAndAdvanceWave(): Promise<void> {
		const {
			runtime,
			pipelineRunId,
			batchConfig,
			transportOverride,
			detach,
			pollIntervalMs,
		} = this.coordinator.options;
		const waitingItems = [...this.waitingInWave.values()];
		const resolvers = this.waveResolvers;
		this.waveResolvers = [];

		try {
			const hasLinkedInFlight = this.collector.existingJobIds.length > 0;
			const prevWaveRes = await runtime.client.execute({
				sql: "SELECT COALESCE(MAX(wave_index), 0) AS max_wave FROM batch_jobs WHERE pipeline_run_id = ? AND stage_id = ?",
				args: [pipelineRunId, this.stageId],
			});
			const nextWaveIndex = Math.max(
				this.waveIndex,
				Number(prevWaveRes.rows[0]?.max_wave ?? 0) + 1,
			);
			this.waveIndex = nextWaveIndex;
			const { submitted, bypassedEntries } =
				await this.collector.flushWithBypass(runtime.client, {
					batchConfig,
					waveIndex: nextWaveIndex,
				});
			for (const entry of bypassedEntries) {
				this.syncBypassRequestKeys.add(
					`${entry.runId}::${entry.stageId}::${entry.requestHash}`,
				);
			}

			// Fast-path when every bucket/chunk in this wave had < minBatchSize requests
			// (e.g. 1 single request): never create a remote batch or suspend in waiting_batch;
			// advance immediately to the next in-process pass where syncBypassRequestKeys
			// routes those requests straight through real-time sync LlmQueue.
			if (submitted.length === 0 && !hasLinkedInFlight) {
				this.collector.clear();
				this.waitingInWave.clear();
				this.waveIndex += 1;
				this.settledInWave = 0;
				this.expectedInWave = this.activeParticipants.size;
				this.flushing = false;
				for (const resolve of resolvers) resolve("next_wave");
				return;
			}

			for (const item of waitingItems) {
				await runtime.journal.finishPipelineStage({
					pipelineRunId,
					runId: item.runId,
					itemKey: item.itemKey,
					stageId: this.stageId,
					nodeKind: "probe",
					probeId: item.probeId,
					status: "waiting_batch",
				});
			}
			await runtime.journal.updatePipelineRunStatus(
				pipelineRunId,
				"waiting_batch",
			);

			if (detach) {
				this.activeParticipants.clear();
				this.waitingInWave.clear();
				this.flushing = false;
				for (const resolve of resolvers) resolve("detach");
				return;
			}

			for (;;) {
				const pollSummary = await pollAndHydrateBatchJobs({
					client: runtime.client,
					batchConfig,
					transportOverride,
					pipelineRunId,
				});
				const openCheck = (
					await runtime.client.execute({
						sql: `SELECT COUNT(*) AS n FROM batch_jobs
						      WHERE pipeline_run_id = ? AND stage_id = ?
						        AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
						args: [pipelineRunId, this.stageId],
					})
				).rows[0];
				const openCount = Number(openCheck?.n ?? 0);
				if (openCount === 0 && pollSummary.stillOpenJobIds.length === 0) {
					break;
				}
				if (openCount === 0) {
					break;
				}
				await new Promise<void>((r) => setTimeout(r, pollIntervalMs));
			}

			if (
				batchConfig.onBatchFail !== "fallback_sync" &&
				(await hasUnrecoveredFailedBatchItems(runtime.client, {
					pipelineRunId,
					stageId: this.stageId,
				}))
			) {
				this.activeParticipants.clear();
				this.waitingInWave.clear();
				this.flushing = false;
				for (const resolve of resolvers) resolve("detach");
				return;
			}

			await runtime.journal.updatePipelineRunStatus(pipelineRunId, "running");
			for (const item of waitingItems) {
				await runtime.journal.startPipelineStage({
					pipelineRunId,
					runId: item.runId,
					itemKey: item.itemKey,
					stageId: this.stageId,
					nodeKind: "probe",
					probeId: item.probeId,
				});
			}

			this.collector.clear();
			this.waitingInWave.clear();
			this.waveIndex += 1;
			this.settledInWave = 0;
			this.expectedInWave = this.activeParticipants.size;
			this.flushing = false;
			for (const resolve of resolvers) resolve("next_wave");
		} catch (err) {
			this.activeParticipants.clear();
			this.waitingInWave.clear();
			this.flushing = false;
			for (const resolve of resolvers) resolve("done");
			console.error(
				`[batch-wave] Stage "${this.stageId}" wave flush failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
}

class CampaignWaveCoordinator {
	private readonly activeTokens = new Set<string>();
	private readonly passedStagesByToken = new Map<string, Set<string>>();
	private readonly arrivedByStage = new Map<
		string,
		Map<string, (session: StageWaveSession) => void>
	>();
	private readonly openSessions = new Set<StageWaveSession>();

	constructor(
		readonly options: {
			runtime: ProbeRuntime;
			pipelineRunId: string;
			pipelineId: string;
			batchConfig: AqvenBatchConfig;
			transportOverride?: BatchTransport;
			detach: boolean;
			pollIntervalMs: number;
		},
	) {}

	registerActiveItem(
		itemToken: string,
		alreadyPassedStages?: Iterable<string>,
	): void {
		this.activeTokens.add(itemToken);
		const passed = new Set<string>(alreadyPassedStages ?? []);
		this.passedStagesByToken.set(itemToken, passed);
	}

	markStagePassed(itemToken: string, stageId: string): void {
		let passed = this.passedStagesByToken.get(itemToken);
		if (!passed) {
			passed = new Set<string>();
			this.passedStagesByToken.set(itemToken, passed);
		}
		passed.add(stageId);
		this.recheckAllStageBarriers();
	}

	removeActiveItem(itemToken: string): void {
		this.activeTokens.delete(itemToken);
		for (const session of this.openSessions) {
			session.removeParticipantOnAbort(itemToken);
		}
		this.recheckAllStageBarriers();
	}

	acquireStageSession(
		stageId: string,
		itemToken: string,
	): Promise<StageWaveSession> {
		if (!this.activeTokens.has(itemToken)) {
			this.registerActiveItem(itemToken);
		}
		return new Promise<StageWaveSession>((resolve) => {
			let arrived = this.arrivedByStage.get(stageId);
			if (!arrived) {
				arrived = new Map();
				this.arrivedByStage.set(stageId, arrived);
			}
			arrived.set(itemToken, resolve);
			this.tryOpenStageBarrier(stageId);
		});
	}

	private recheckAllStageBarriers(): void {
		for (const stageId of [...this.arrivedByStage.keys()]) {
			this.tryOpenStageBarrier(stageId);
		}
	}

	private tryOpenStageBarrier(stageId: string): void {
		const arrived = this.arrivedByStage.get(stageId);
		if (!arrived || arrived.size === 0) return;

		for (const activeTok of this.activeTokens) {
			if (arrived.has(activeTok)) continue;
			if (this.passedStagesByToken.get(activeTok)?.has(stageId)) continue;
			return;
		}

		this.arrivedByStage.delete(stageId);
		const participants = [...arrived.keys()];
		const resolvers = [...arrived.values()];
		const session = new StageWaveSession(this, stageId, participants);
		this.openSessions.add(session);
		for (const resolve of resolvers) {
			resolve(session);
		}
	}
}

interface StageRunnerContext {
	runtime: ProbeRuntime;
	pipeline: PipelineDefinition;
	pipelineRunId: string;
	datasetRef: string;
	kind: RunKind;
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

/**
 * Compile a `PipelineDefinition` into an item-level `ProbeDefinition` backed
 * by a durable VoltAgent workflow so every item run uses `PlatformWorkflowMemory`
 * checkpoints, `Journal` trace linking, and `resumeHitlProbe`.
 */
export function compilePipelineItemProbe(
	pipeline: PipelineDefinition,
	runnerCtx?: StageRunnerContext,
): ProbeDefinition {
	const defaultCheckPolicy = pipeline.execution?.onCheckFail ?? "block";
	const mode = pipeline.execution?.mode ?? "settle";
	const resolveItemIdentity = (resolvedRunId: string) => {
		const mapped = runnerCtx?.itemMetaByRunId?.get(resolvedRunId);
		const itemKey =
			mapped?.itemKey ??
			currentScope()?.itemKey ??
			runnerCtx?.itemKey ??
			resolvedRunId;
		const itemLabel = mapped?.itemLabel ?? runnerCtx?.itemLabel ?? itemKey;
		const itemToken = runnerCtx?.itemToken ?? resolvedRunId;
		return { itemKey, itemLabel, itemToken };
	};

	const hydrateStageFromJournal = async (
		resolvedRunId: string,
		wfState: DurablePipelineItemState | undefined,
		stageKey: string,
	): Promise<unknown> => {
		const meta = wfState?.completedStages?.[stageKey];
		if (!meta) return undefined;
		if (meta.skipped) return null;
		const targetStepId = meta.refStepId ?? stageKey;
		if (runnerCtx) {
			const hydrated = await readHydratedStepOutput(
				runnerCtx.runtime,
				resolvedRunId,
				pipeline.id,
				targetStepId,
			);
			if (hydrated.found) {
				return hydrated.value;
			}
		}
		if ("output" in meta && meta.output !== undefined) {
			return meta.output;
		}
		return undefined;
	};

	const runWithLazyStepContext = async <T>(
		resolvedRunId: string,
		wfState: DurablePipelineItemState | undefined,
		data: unknown,
		initialInput: unknown,
		fn: (ctx: PipelineStepContext) => T | Promise<T>,
	): Promise<T> => {
		const completedRec = wfState?.completedStages ?? {};
		const knownKeys = Object.keys(completedRec);
		const localCache = new Map<string, unknown>();
		try {
			const preKeys = extractReferencedStepKeys(fn, knownKeys);
			for (const k of preKeys) {
				if (!localCache.has(k)) {
					localCache.set(
						k,
						await hydrateStageFromJournal(resolvedRunId, wfState, k),
					);
				}
			}
			const stepsProxy = new Proxy({} as Record<string, unknown>, {
				get(_target, prop) {
					if (typeof prop !== "string" || !(prop in completedRec)) {
						return undefined;
					}
					if (completedRec[prop]?.skipped) {
						return null;
					}
					if (localCache.has(prop)) {
						return localCache.get(prop);
					}
					throw new LazyStepMissSignal(prop);
				},
				has(_target, prop) {
					return typeof prop === "string" && prop in completedRec;
				},
				ownKeys() {
					return Object.keys(completedRec);
				},
				getOwnPropertyDescriptor(_target, prop) {
					if (typeof prop !== "string" || !(prop in completedRec)) {
						return undefined;
					}
					return {
						configurable: true,
						enumerable: true,
						writable: false,
						value: completedRec[prop]?.skipped ? null : localCache.get(prop),
					};
				},
			});

			for (;;) {
				try {
					return await fn({
						data,
						initialInput,
						steps: stepsProxy,
					});
				} catch (err) {
					if (err instanceof LazyStepMissSignal) {
						localCache.set(
							err.stageKey,
							await hydrateStageFromJournal(
								resolvedRunId,
								wfState,
								err.stageKey,
							),
						);
						continue;
					}
					throw err;
				}
			}
		} finally {
			localCache.clear();
		}
	};

	const itemWorkflow = defineWorkflow({
		id: pipeline.id,
		name: pipeline.name ?? pipeline.id,
		input: pipeline.input ?? z.any(),
		result: pipeline.result ?? z.any(),
		inferences: {},
		build: (_deps, { chain }) => {
			const appendSequence = (
				// biome-ignore lint/suspicious/noExplicitAny: dynamic chain construction
				targetChain: any,
				ops: readonly InternalStageOp[],
				prefix = "",
				inheritedPolicy: StageCheckPolicy = defaultCheckPolicy,
			) => {
				for (const op of ops) {
					if (op.op === "probe") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						const checkPolicy = op.onCheckFail ?? inheritedPolicy;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							stepType: "probe",
							pattern: "workflow",
							execute: async (rawCtx: {
								data: unknown;
								initialInput: unknown;
								steps: Record<string, unknown>;
								resumeData?: unknown;
								state?: {
									executionId?: string;
									workflowState?: DurablePipelineItemState;
								};
								setWorkflowState?: (
									updater: (
										prev: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => void;
								suspend: (
									reason?: string,
									suspendData?: unknown,
								) => Promise<never>;
							}) => {
								const wfState: DurablePipelineItemState =
									rawCtx.state?.workflowState ?? {};
								if (
									wfState.completedStages &&
									Object.values(wfState.completedStages).some(
										(entry) => isPlainRecord(entry) && "output" in entry,
									)
								) {
									const cleaned = stripLegacyCompletedOutputs(
										wfState.completedStages as Record<string, unknown>,
									);
									wfState.completedStages = cleaned;
									rawCtx.setWorkflowState?.((prev) => ({
										...(prev ?? {}),
										completedStages: stripLegacyCompletedOutputs(
											prev?.completedStages as
												| Record<string, unknown>
												| undefined,
										),
									}));
								}
								const earlyRunId =
									currentScope()?.runId ??
									rawCtx.state?.executionId ??
									"unknown-run";
								const earlyIdentity = resolveItemIdentity(earlyRunId);
								const cached = wfState.completedStages?.[stageId];
								if (cached) {
									runnerCtx?.waveCoordinator?.markStagePassed(
										earlyIdentity.itemToken,
										stageId,
									);
									return await hydrateStageFromJournal(
										earlyRunId,
										wfState,
										stageId,
									);
								}

								const runId =
									currentScope()?.runId ??
									rawCtx.state?.executionId ??
									"unknown-run";
								const {
									itemKey: activeItemKey,
									itemLabel: activeItemLabel,
									itemToken: activeItemToken,
								} = resolveItemIdentity(runId);
								const policy = resolvePolicy({
									probe: op.probe.defaultPolicy,
									cli: runnerCtx?.policyOverride,
								});

								const persistCompleted = (skipped = false) => {
									runnerCtx?.waveCoordinator?.markStagePassed(
										activeItemToken,
										stageId,
									);
									rawCtx.setWorkflowState?.((prev) => ({
										...(prev ?? {}),
										completedStages: {
											...stripLegacyCompletedOutputs(prev?.completedStages),
											[stageId]: { skipped },
											...(localId !== stageId
												? { [localId]: { skipped, refStepId: stageId } }
												: {}),
										},
									}));
								};

								// 1. Check if resuming from a stage_check_failed HITL suspension
								let retryOperatorGuidance: OperatorGuidance | undefined;
								let priorCheckFailureAccum = {
									durationMs: 0,
									inputTokens: 0,
									outputTokens: 0,
									costUsd: 0,
								};
								const pendingCheck = wfState.pendingCheckFailures?.[stageId];
								if (pendingCheck && rawCtx.resumeData !== undefined) {
									const resumeRec = isPlainRecord(rawCtx.resumeData)
										? rawCtx.resumeData
										: {};
									const action =
										typeof resumeRec.action === "string"
											? resumeRec.action
											: undefined;
									const failedChecksFromPending =
										pendingCheck.stageChecks.filter(
											(c) => c.status === "failed",
										);
									const failedNames = failedChecksFromPending.map(
										(c) => c.name,
									);
									rawCtx.setWorkflowState?.((prev) => {
										const { [stageId]: _cleared, ...nextPending } =
											prev?.pendingCheckFailures ?? {};
										if (action === "retry_with_note") {
											const { [stageId]: _clearedChild, ...nextSuspended } =
												prev?.suspendedChildExecutions ?? {};
											return {
												...(prev ?? {}),
												pendingCheckFailures: nextPending,
												suspendedChildExecutions: nextSuspended,
											};
										}
										return {
											...(prev ?? {}),
											pendingCheckFailures: nextPending,
										};
									});
									if (action === "continue" || resumeRec.proceed === true) {
										const pendingArtifactKey = `${stageId}::__pending_output`;
										const resolvedPendingOutput =
											pendingCheck.stageOutput !== undefined
												? pendingCheck.stageOutput
												: runnerCtx
													? await runnerCtx.runtime.journal.getArtifact(
															runId,
															pendingArtifactKey,
														)
													: undefined;
										if (runnerCtx) {
											await runnerCtx.runtime.client.execute({
												sql: "DELETE FROM artifacts WHERE run_id = ? AND name = ?",
												args: [runId, pendingArtifactKey],
											});
											await runnerCtx.runtime.journal.finishPipelineStage({
												pipelineRunId: runnerCtx.pipelineRunId,
												runId,
												itemKey: activeItemKey,
												stageId,
												nodeKind: "probe",
												probeId: op.probe.id,
												status: "done",
												checks: pendingCheck.stageChecks,
												metrics: pendingCheck.stageMetrics,
												durationMs: pendingCheck.durationMs,
												inputTokens: pendingCheck.inputTokens,
												outputTokens: pendingCheck.outputTokens,
												costUsd: pendingCheck.costUsd,
											});
										}
										persistCompleted(false);
										return resolvedPendingOutput;
									}
									if (action === "retry_with_note") {
										const rawNote =
											typeof resumeRec.note === "string" &&
											resumeRec.note.trim().length > 0
												? resumeRec.note.trim()
												: typeof resumeRec.comment === "string" &&
														resumeRec.comment.trim().length > 0
													? resumeRec.comment.trim()
													: typeof resumeRec.guidance === "string" &&
															resumeRec.guidance.trim().length > 0
														? resumeRec.guidance.trim()
														: "";
										retryOperatorGuidance = {
											note: rawNote,
											stageId,
											priorReason:
												failedNames.length > 0
													? `Stage "${stageId}" failed checks: ${failedNames.join(", ")}`
													: `Stage "${stageId}" failed validation checks`,
											failedChecks: failedChecksFromPending.map((c) => ({
												name: c.name,
												...(c.details !== undefined
													? { details: c.details }
													: {}),
											})),
										};
										priorCheckFailureAccum = {
											durationMs: pendingCheck.durationMs,
											inputTokens: pendingCheck.inputTokens,
											outputTokens: pendingCheck.outputTokens,
											costUsd: pendingCheck.costUsd,
										};
										const staleChildId =
											wfState.suspendedChildExecutions?.[stageId]
												?.childExecutionId;
										if (staleChildId) {
											runnerCtx?.runtime.releaseExecution?.(staleChildId);
										}
										runnerCtx?.runtime.releaseExecution?.(
											`${runId}::stage::${stageId}`,
										);
										if (runnerCtx) {
											await runnerCtx.runtime.client.execute({
												sql: "DELETE FROM artifacts WHERE run_id = ? AND name LIKE ?",
												args: [runId, `${stageId}::%`],
											});
										}
									} else {
										if (runnerCtx) {
											await runnerCtx.runtime.journal.finishPipelineStage({
												pipelineRunId: runnerCtx.pipelineRunId,
												runId,
												itemKey: activeItemKey,
												stageId,
												nodeKind: "probe",
												probeId: op.probe.id,
												status: "blocked",
												checks: pendingCheck.stageChecks,
												metrics: pendingCheck.stageMetrics,
												error: `Blocked by HITL decision after failed checks: ${failedNames.join(", ")}`,
												durationMs: pendingCheck.durationMs,
												inputTokens: pendingCheck.inputTokens,
												outputTokens: pendingCheck.outputTokens,
												costUsd: pendingCheck.costUsd,
											});
										}
										throw new StageBlockedError(stageId, failedNames);
									}
								}

								// 2. Universal pipeline-level HITL skip/abort action
								if (rawCtx.resumeData !== undefined) {
									const resumeRec = isPlainRecord(rawCtx.resumeData)
										? rawCtx.resumeData
										: {};
									if (
										resumeRec.action === "skip_item" ||
										resumeRec.action === "abort_item"
									) {
										if (runnerCtx) {
											await runnerCtx.runtime.journal.finishPipelineStage({
												pipelineRunId: runnerCtx.pipelineRunId,
												runId,
												itemKey: activeItemKey,
												stageId,
												nodeKind: "probe",
												probeId: op.probe.id,
												status: "blocked",
												error: `Item halted by HITL action "${String(resumeRec.action)}"`,
											});
										}
										throw new StageBlockedError(
											stageId,
											[String(resumeRec.action)],
											`Item halted at "${stageId}" by HITL action "${String(resumeRec.action)}"`,
										);
									}
								}

								// 3. Conditional `when` guard
								if (op.when) {
									const shouldRun = await runWithLazyStepContext(
										runId,
										wfState,
										rawCtx.data,
										rawCtx.initialInput,
										op.when,
									);
									if (!shouldRun) {
										if (runnerCtx) {
											await runnerCtx.runtime.journal.finishPipelineStage({
												pipelineRunId: runnerCtx.pipelineRunId,
												runId,
												itemKey: activeItemKey,
												stageId,
												nodeKind: "probe",
												probeId: op.probe.id,
												status: "skipped",
												durationMs: 0,
											});
										}
										persistCompleted(true);
										return null;
									}
								}

								// 4. Adapt & validate stage input
								let stageInput = op.adapt
									? await runWithLazyStepContext(
											runId,
											wfState,
											rawCtx.data,
											rawCtx.initialInput,
											op.adapt,
										)
									: rawCtx.data;
								const inputSchema = op.probe.workflow?.input as
									| z.ZodType
									| undefined;
								if (inputSchema && typeof inputSchema.parse === "function") {
									stageInput = inputSchema.parse(stageInput);
								}

								if (!runnerCtx) {
									throw new Error(
										`Pipeline "${pipeline.id}" requires runtime context to execute stage "${stageId}"`,
									);
								}

								const stageBatchEnabled =
									retryOperatorGuidance === undefined &&
									op.batch !== false &&
									Boolean(runnerCtx.waveCoordinator);
								const waveSession =
									stageBatchEnabled && runnerCtx.waveCoordinator
										? await runnerCtx.waveCoordinator.acquireStageSession(
												stageId,
												activeItemToken,
											)
										: undefined;

								await runnerCtx.runtime.journal.startPipelineStage({
									pipelineRunId: runnerCtx.pipelineRunId,
									runId,
									itemKey: activeItemKey,
									stageId,
									nodeKind: "probe",
									probeId: op.probe.id,
								});

								const maxAttemptRow = (
									await runnerCtx.runtime.client.execute({
										sql: "SELECT COALESCE(MAX(attempt_seq), 0) AS max_seq FROM attempts WHERE run_id = ?",
										args: [runId],
									})
								).rows[0];
								const beforeAttemptSeq = Number(maxAttemptRow?.max_seq ?? 0);
								const startedAtMs = Date.now();

								const { workflow: stageWorkflow } =
									await runnerCtx.runtime.prepareProbeWorkflow(op.probe, {
										policy,
										modelOverride: runnerCtx.modelOverride,
									});
								const suspendedChild = retryOperatorGuidance
									? undefined
									: wfState.suspendedChildExecutions?.[stageId];
								const childExecutionId = retryOperatorGuidance
									? `${runId}::stage::${stageId}::retry-${beforeAttemptSeq + 1}`
									: (suspendedChild?.childExecutionId ??
										`${runId}::stage::${stageId}`);
								const runWithOptionalGuidance = <T>(
									fn: () => Promise<T>,
								): Promise<T> =>
									retryOperatorGuidance
										? withOperatorGuidance(retryOperatorGuidance, fn)
										: fn();

								type StageExecResult = Awaited<
									ReturnType<typeof stageWorkflow.run>
								>;
								const isInternalBatchResume =
									isPlainRecord(rawCtx.resumeData) &&
									rawCtx.resumeData.__aqvenBatchResume === true;

								let execRes!: StageExecResult;
								if (!waveSession) {
									const stageScope = {
										itemKey: activeItemKey,
										policy,
										...(runnerCtx.runtime.waitForBackpressure
											? {
													waitForBackpressure:
														runnerCtx.runtime.waitForBackpressure,
												}
											: {}),
										...(runnerCtx.runtime.maxInFlightWindow !== undefined
											? {
													maxInFlightWindow:
														runnerCtx.runtime.maxInFlightWindow,
												}
											: {}),
									};
									try {
										execRes = await runWithOptionalGuidance(() =>
											withScope(stageScope, async () => {
												if (
													rawCtx.resumeData !== undefined &&
													!isInternalBatchResume &&
													suspendedChild
												) {
													const resumed =
														await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
															stageWorkflow.id,
															suspendedChild.childExecutionId,
															rawCtx.resumeData,
														);
													if (!resumed) {
														throw new Error(
															`Failed to resume suspended stage "${stageId}" (${suspendedChild.childExecutionId})`,
														);
													}
													return resumed as unknown as StageExecResult;
												}
												return stageWorkflow.run(stageInput, {
													executionId: childExecutionId,
													checkpointInterval: 1,
													suspendController: createStepSuspendController(),
												});
											}),
										);

										// Auto mode: automatically apply configured `autoResumeData` once
										if (
											execRes.status === "suspended" &&
											mode === "auto" &&
											pipeline.execution?.autoResumeData !== undefined &&
											!wfState.autoResumedStages?.[stageId]
										) {
											rawCtx.setWorkflowState?.((prev) => ({
												...(prev ?? {}),
												autoResumedStages: {
													...(prev?.autoResumedStages ?? {}),
													[stageId]: true,
												},
											}));
											const rawAutoSuspend = execRes.suspension?.suspendData;
											const rawAutoRec = isPlainRecord(rawAutoSuspend)
												? rawAutoSuspend
												: undefined;
											const snap: RunSuspensionSnapshot = {
												stageId,
												...(execRes.suspension?.reason
													? { reason: execRes.suspension.reason }
													: {}),
												...(typeof rawAutoRec?.reasonCode === "string"
													? { reasonCode: rawAutoRec.reasonCode }
													: {}),
												...(rawAutoSuspend !== undefined
													? { suspendData: rawAutoSuspend }
													: {}),
												...(Array.isArray(rawAutoRec?.availableActions)
													? {
															availableActions:
																rawAutoRec.availableActions.filter(
																	(a): a is string => typeof a === "string",
																),
														}
													: {}),
												suspendedAt: new Date().toISOString(),
											};
											const autoPayload =
												typeof pipeline.execution.autoResumeData === "function"
													? await pipeline.execution.autoResumeData(snap, {
															key: activeItemKey,
															label: activeItemLabel,
														})
													: pipeline.execution.autoResumeData;
											execRes = await withScope(stageScope, async () => {
												const resumed =
													await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
														stageWorkflow.id,
														execRes.executionId,
														autoPayload ?? {},
													);
												if (!resumed) {
													throw new Error(
														`Failed to auto-resume suspended stage "${stageId}" (${execRes.executionId})`,
													);
												}
												return resumed as unknown as StageExecResult;
											});
										}
									} catch (stageError) {
										if (!isWorkflowControlSignal(stageError)) {
											runnerCtx.runtime.releaseExecution?.(childExecutionId);
										}
										throw stageError;
									}
								} else {
									const stageInfo: StageWaveItemInfo = {
										runId,
										itemKey: activeItemKey,
										probeId: op.probe.id,
									};
									const batchMaxWindow = Math.max(
										runnerCtx.runtime.maxInFlightWindow ?? 64,
										1024,
									);
									for (;;) {
										const passStepRowIds: string[] = [];
										const { waveIndex, batchCtx } = waveSession.beginItemPass(
											activeItemToken,
											stageInfo,
										);
										const baseJournal =
											currentScope()?.journal ?? runnerCtx.runtime.journal;
										const passJournal = createBatchPassJournalProxy(
											baseJournal as Journal,
											batchCtx,
											passStepRowIds,
										);
										const batchStageScope = {
											itemKey: activeItemKey,
											policy,
											journal: passJournal,
											maxInFlightWindow: batchMaxWindow,
										};

										let caughtError: unknown;
										let sawPending = false;
										try {
											execRes = await withBatchStageContext(batchCtx, () =>
												withScope(batchStageScope, async () => {
													if (
														rawCtx.resumeData !== undefined &&
														!isInternalBatchResume &&
														suspendedChild
													) {
														const resumed =
															await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
																stageWorkflow.id,
																suspendedChild.childExecutionId,
																rawCtx.resumeData,
															);
														if (!resumed) {
															throw new Error(
																`Failed to resume suspended stage "${stageId}" (${suspendedChild.childExecutionId})`,
															);
														}
														return resumed as unknown as StageExecResult;
													}
													return stageWorkflow.run(stageInput, {
														executionId: childExecutionId,
														checkpointInterval: 1,
														suspendController: createStepSuspendController(),
													});
												}),
											);
											await batchCtx.tracker.waitForInFlight();
											sawPending = batchCtx.sawPendingSignal;
										} catch (err) {
											await batchCtx.tracker.waitForInFlight();
											if (
												batchCtx.sawPendingSignal ||
												isBatchPendingSignal(err)
											) {
												sawPending = true;
											} else {
												caughtError = err;
											}
										}

										if (caughtError !== undefined) {
											waveSession.removeParticipantOnAbort(activeItemToken);
											if (!isWorkflowControlSignal(caughtError)) {
												runnerCtx.runtime.releaseExecution?.(childExecutionId);
											}
											throw caughtError;
										}

										if (sawPending) {
											await cleanupTransientBatchPassSteps(
												runnerCtx.runtime,
												passStepRowIds,
											);
											runnerCtx.runtime.releaseExecution?.(childExecutionId);
											const directive = await waveSession.completeItemPass(
												activeItemToken,
												"needs_batch",
												stageInfo,
											);
											if (directive === "detach") {
												return await rawCtx.suspend(
													`Stage "${stageId}" waiting for async batch completion`,
													{
														stageId,
														reasonCode: "waiting_batch",
														waveIndex,
													},
												);
											}
											continue;
										}

										if (
											execRes.status === "suspended" &&
											mode === "auto" &&
											pipeline.execution?.autoResumeData !== undefined &&
											!wfState.autoResumedStages?.[stageId]
										) {
											rawCtx.setWorkflowState?.((prev) => ({
												...(prev ?? {}),
												autoResumedStages: {
													...(prev?.autoResumedStages ?? {}),
													[stageId]: true,
												},
											}));
											const rawAutoSuspend = execRes.suspension?.suspendData;
											const rawAutoRec = isPlainRecord(rawAutoSuspend)
												? rawAutoSuspend
												: undefined;
											const snap: RunSuspensionSnapshot = {
												stageId,
												...(execRes.suspension?.reason
													? { reason: execRes.suspension.reason }
													: {}),
												...(typeof rawAutoRec?.reasonCode === "string"
													? { reasonCode: rawAutoRec.reasonCode }
													: {}),
												...(rawAutoSuspend !== undefined
													? { suspendData: rawAutoSuspend }
													: {}),
												...(Array.isArray(rawAutoRec?.availableActions)
													? {
															availableActions:
																rawAutoRec.availableActions.filter(
																	(a): a is string => typeof a === "string",
																),
														}
													: {}),
												suspendedAt: new Date().toISOString(),
											};
											const autoPayload =
												typeof pipeline.execution.autoResumeData === "function"
													? await pipeline.execution.autoResumeData(snap, {
															key: activeItemKey,
															label: activeItemLabel,
														})
													: pipeline.execution.autoResumeData;
											execRes = await withScope(
												{
													itemKey: activeItemKey,
													policy,
													maxInFlightWindow: batchMaxWindow,
												},
												async () => {
													const resumed =
														await WorkflowRegistry.getInstance().resumeSuspendedWorkflow(
															stageWorkflow.id,
															execRes.executionId,
															autoPayload ?? {},
														);
													if (!resumed) {
														throw new Error(
															`Failed to auto-resume suspended stage "${stageId}" (${execRes.executionId})`,
														);
													}
													return resumed as unknown as StageExecResult;
												},
											);
										}

										await waveSession.completeItemPass(
											activeItemToken,
											"settled",
										);
										break;
									}
								}

								const durationMs =
									priorCheckFailureAccum.durationMs +
									(Date.now() - startedAtMs);
								const telemetry = await computeStageTelemetrySlice(
									runnerCtx.runtime,
									runId,
									beforeAttemptSeq,
								);
								const totalInputTokens =
									priorCheckFailureAccum.inputTokens +
									telemetry.usage.inputTokens;
								const totalOutputTokens =
									priorCheckFailureAccum.outputTokens +
									telemetry.usage.outputTokens;
								const totalCostUsd =
									priorCheckFailureAccum.costUsd + telemetry.usage.cost;

								if (execRes.status === "suspended") {
									rawCtx.setWorkflowState?.((prev) => ({
										...(prev ?? {}),
										suspendedChildExecutions: {
											...(prev?.suspendedChildExecutions ?? {}),
											[stageId]: {
												childWorkflowId: stageWorkflow.id,
												childExecutionId: execRes.executionId,
											},
										},
									}));
									const rawSuspend = execRes.suspension?.suspendData;
									const rawRec = isPlainRecord(rawSuspend)
										? rawSuspend
										: undefined;
									const reasonCode =
										typeof rawRec?.reasonCode === "string"
											? rawRec.reasonCode
											: undefined;
									const availableActions = Array.isArray(
										rawRec?.availableActions,
									)
										? rawRec.availableActions.filter(
												(a): a is string => typeof a === "string",
											)
										: undefined;
									const stepIdx = execRes.suspension?.stepIndex;
									const childStepId =
										typeof stepIdx === "number"
											? stageWorkflow.steps[stepIdx]?.id
											: undefined;
									const snapshot: RunSuspensionSnapshot = {
										stepId: childStepId ?? stageId,
										stageId,
										reason:
											execRes.suspension?.reason ??
											`Stage "${stageId}" suspended`,
										...(reasonCode ? { reasonCode } : {}),
										...(rawSuspend !== undefined
											? { suspendData: rawSuspend }
											: {}),
										...(availableActions ? { availableActions } : {}),
										suspendedAt: new Date().toISOString(),
										childWorkflowId: stageWorkflow.id,
										childExecutionId: execRes.executionId,
									};
									await runnerCtx.runtime.journal.finishPipelineStage({
										pipelineRunId: runnerCtx.pipelineRunId,
										runId,
										itemKey: activeItemKey,
										stageId,
										nodeKind: "probe",
										probeId: op.probe.id,
										status: "suspended",
										suspend: snapshot,
										durationMs,
										inputTokens: totalInputTokens,
										outputTokens: totalOutputTokens,
										costUsd: totalCostUsd,
									});
									return await rawCtx.suspend(snapshot.reason, {
										...(rawRec ??
											(rawSuspend !== undefined ? { value: rawSuspend } : {})),
										stageId,
										childWorkflowId: stageWorkflow.id,
										childExecutionId: execRes.executionId,
										...(reasonCode ? { reasonCode } : {}),
										...(availableActions ? { availableActions } : {}),
									});
								}

								// Release settled child stage execution cache immediately (N_items × M_stages bound)
								runnerCtx.runtime.releaseExecution?.(childExecutionId);
								if (
									execRes.executionId &&
									execRes.executionId !== childExecutionId
								) {
									runnerCtx.runtime.releaseExecution?.(execRes.executionId);
								}

								// Clear any previous suspendedChildExecutions entry once settled
								if (suspendedChild) {
									rawCtx.setWorkflowState?.((prev) => {
										const { [stageId]: _cleared, ...restSuspended } =
											prev?.suspendedChildExecutions ?? {};
										return {
											...(prev ?? {}),
											suspendedChildExecutions: restSuspended,
										};
									});
								}

								if (
									execRes.status !== "completed" ||
									execRes.result === undefined
								) {
									const errMsg = `Stage "${stageId}" failed (${String(execRes.status)})`;
									await runnerCtx.runtime.journal.finishPipelineStage({
										pipelineRunId: runnerCtx.pipelineRunId,
										runId,
										itemKey: activeItemKey,
										stageId,
										nodeKind: "probe",
										probeId: op.probe.id,
										status: "error",
										error: errMsg,
										durationMs,
										inputTokens: totalInputTokens,
										outputTokens: totalOutputTokens,
										costUsd: totalCostUsd,
									});
									throw new Error(errMsg);
								}

								const stageOutput = execRes.result;
								const stageChecks: Array<{
									name: string;
									status: CheckStatus;
									details?: unknown;
								}> = [];
								const stageMetrics: Record<string, unknown> = {};

								if (op.probe.evaluate) {
									const stageEvalEmbedder = op.probe.stability?.embedder
										? createCachedEmbedder(
												runnerCtx.runtime.client,
												op.probe.stability.embedder,
											)
										: runnerCtx.evaluateEmbedder;
									const stageJournal = createStageEvaluateJournal(
										runnerCtx.runtime.journal,
										stageId,
										telemetry,
										stageChecks,
										stageMetrics,
									);
									await op.probe.evaluate({
										journal: stageJournal,
										runId,
										result: stageOutput,
										input: stageInput,
										...(stageEvalEmbedder
											? { embedder: stageEvalEmbedder }
											: {}),
									});
								}

								const failedChecks = stageChecks.filter(
									(c) => c.status === "failed",
								);
								if (failedChecks.length > 0) {
									const failedNames = failedChecks.map((c) => c.name);
									if (checkPolicy === "block") {
										await runnerCtx.runtime.journal.finishPipelineStage({
											pipelineRunId: runnerCtx.pipelineRunId,
											runId,
											itemKey: activeItemKey,
											stageId,
											nodeKind: "probe",
											probeId: op.probe.id,
											status: "blocked",
											checks: stageChecks,
											metrics: stageMetrics,
											error: `Stage checks failed: ${failedNames.join(", ")}`,
											durationMs,
											inputTokens: totalInputTokens,
											outputTokens: totalOutputTokens,
											costUsd: totalCostUsd,
										});
										throw new StageBlockedError(stageId, failedNames);
									}
									if (checkPolicy === "suspend") {
										const checkFailedActions = [
											"retry_with_note",
											"continue",
											"block",
										];
										const pendingArtifactKey = `${stageId}::__pending_output`;
										await runnerCtx.runtime.client.execute({
											sql: "DELETE FROM artifacts WHERE run_id = ? AND name = ?",
											args: [runId, pendingArtifactKey],
										});
										await runnerCtx.runtime.journal.addArtifact(
											runId,
											pendingArtifactKey,
											stageOutput,
										);
										rawCtx.setWorkflowState?.((prev) => ({
											...(prev ?? {}),
											pendingCheckFailures: {
												...(prev?.pendingCheckFailures ?? {}),
												[stageId]: {
													stageChecks,
													stageMetrics,
													durationMs,
													inputTokens: totalInputTokens,
													outputTokens: totalOutputTokens,
													costUsd: totalCostUsd,
												},
											},
										}));
										const reason = `Stage "${stageId}" failed checks: ${failedNames.join(", ")}`;
										const suspendPayload = {
											stageId,
											reasonCode: "stage_check_failed",
											failedChecks,
											availableActions: checkFailedActions,
										};
										await runnerCtx.runtime.journal.finishPipelineStage({
											pipelineRunId: runnerCtx.pipelineRunId,
											runId,
											itemKey: activeItemKey,
											stageId,
											nodeKind: "probe",
											probeId: op.probe.id,
											status: "suspended",
											checks: stageChecks,
											metrics: stageMetrics,
											suspend: {
												stepId: stageId,
												stageId,
												reason,
												reasonCode: "stage_check_failed",
												suspendData: suspendPayload,
												availableActions: checkFailedActions,
												suspendedAt: new Date().toISOString(),
											},
											durationMs,
											inputTokens: totalInputTokens,
											outputTokens: totalOutputTokens,
											costUsd: totalCostUsd,
										});
										return await rawCtx.suspend(reason, suspendPayload);
									}
									// checkPolicy === "continue": record failed checks on stage row and proceed
								}

								await runnerCtx.runtime.journal.finishPipelineStage({
									pipelineRunId: runnerCtx.pipelineRunId,
									runId,
									itemKey: activeItemKey,
									stageId,
									nodeKind: "probe",
									probeId: op.probe.id,
									status: "done",
									checks: stageChecks,
									metrics: stageMetrics,
									durationMs,
									inputTokens: totalInputTokens,
									outputTokens: totalOutputTokens,
									costUsd: totalCostUsd,
								});
								persistCompleted(false);
								return stageOutput;
							},
						});
						continue;
					}

					if (op.op === "pipeline") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const checkPolicy = op.onCheckFail ?? inheritedPolicy;
						if (op.adapt || op.when) {
							targetChain.andThen({
								id: `${stageId}::__entry`,
								name: `${op.name ?? stageId} (entry)`,
								execute: async (rawCtx: {
									data: unknown;
									initialInput: unknown;
									state?: {
										executionId?: string;
										workflowState?: DurablePipelineItemState;
									};
									setWorkflowState?: (
										u: (
											p: DurablePipelineItemState | undefined,
										) => DurablePipelineItemState,
									) => void;
								}) => {
									const wfState = rawCtx.state?.workflowState ?? {};
									const runId =
										currentScope()?.runId ??
										rawCtx.state?.executionId ??
										"unknown-run";
									if (
										op.when &&
										!(await runWithLazyStepContext(
											runId,
											wfState,
											rawCtx.data,
											rawCtx.initialInput,
											op.when,
										))
									) {
										rawCtx.setWorkflowState?.((prev) => ({
											...(prev ?? {}),
											completedStages: {
												...stripLegacyCompletedOutputs(prev?.completedStages),
												[stageId]: { skipped: true },
												...(op.id !== stageId
													? { [op.id]: { skipped: true, refStepId: stageId } }
													: {}),
											},
										}));
										return { __subPipelineSkipped: true };
									}
									return op.adapt
										? await runWithLazyStepContext(
												runId,
												wfState,
												rawCtx.data,
												rawCtx.initialInput,
												op.adapt,
											)
										: rawCtx.data;
								},
							});
						}
						const guardedSubOps: InternalStageOp[] = op.when
							? op.pipeline.stages.map((child) =>
									child.op === "probe" || child.op === "pipeline"
										? {
												...child,
												when: async (ctx: PipelineStepContext) => {
													if (
														isPlainRecord(ctx.data) &&
														ctx.data.__subPipelineSkipped === true
													) {
														return false;
													}
													return child.when ? await child.when(ctx) : true;
												},
											}
										: child,
								)
							: op.pipeline.stages;
						appendSequence(targetChain, guardedSubOps, stageId, checkPolicy);
						targetChain.andThen({
							id: `${stageId}::__exit`,
							name: `${op.name ?? stageId} (output)`,
							execute: async (rawCtx: {
								data: unknown;
								state?: { workflowState?: DurablePipelineItemState };
								setWorkflowState?: (
									u: (
										p: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => void;
							}) => {
								const out =
									isPlainRecord(rawCtx.data) &&
									rawCtx.data.__subPipelineSkipped === true
										? null
										: rawCtx.data;
								rawCtx.setWorkflowState?.((prev) => ({
									...(prev ?? {}),
									completedStages: {
										...stripLegacyCompletedOutputs(prev?.completedStages),
										[stageId]: {
											skipped: out === null,
											refStepId: `${stageId}::__exit`,
										},
										...(op.id !== stageId
											? {
													[op.id]: {
														skipped: out === null,
														refStepId: `${stageId}::__exit`,
													},
												}
											: {}),
									},
								}));
								return out;
							},
						});
						continue;
					}

					if (op.op === "all") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							pattern: "diverge",
							execute: async (rawCtx: {
								data: unknown;
								initialInput: unknown;
								resumeData?: unknown;
								state?: {
									executionId?: string;
									workflowState?: DurablePipelineItemState;
								};
								setWorkflowState?: (
									u: (
										p: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => void;
								suspend: (
									reason?: string,
									suspendData?: unknown,
								) => Promise<never>;
							}) => {
								let liveWorkflowState: DurablePipelineItemState =
									rawCtx.state?.workflowState ?? {};
								const allRunId =
									currentScope()?.runId ??
									rawCtx.state?.executionId ??
									"unknown-run";
								if (liveWorkflowState.completedStages?.[stageId]) {
									return await hydrateStageFromJournal(
										allRunId,
										liveWorkflowState,
										stageId,
									);
								}
								const updateLiveWorkflowState = (
									updater: (
										prev: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => {
									liveWorkflowState = updater(liveWorkflowState);
									rawCtx.setWorkflowState?.(updater);
								};
								// Execute branches concurrently while sharing durable completedStages!
								const branchEntries = Object.entries(op.branches);
								let suspendedSignal: unknown = null;
								let firstError: unknown = null;
								const branchOutputs: Record<string, unknown> = {};

								await Promise.all(
									branchEntries.map(async ([branchKey, branchOps]) => {
										try {
											const branchChain = createWorkflowChain({
												id: `${pipeline.id}::${stageId}::${branchKey}`,
												name: `${stageId}.${branchKey}`,
												input: z.any(),
												result: z.any(),
											});
											appendSequence(
												branchChain,
												branchOps,
												prefix,
												inheritedPolicy,
											);
											// Execute each branch step sequentially in this async task
											// forwarding `updateLiveWorkflowState` and `rawCtx.suspend`
											const rawSteps = (
												branchChain as unknown as {
													steps: Array<{
														id: string;
														execute: (c: unknown) => Promise<unknown>;
													}>;
												}
											).steps;
											let cursor = rawCtx.data;
											for (const s of rawSteps) {
												const alreadyDone = Boolean(
													liveWorkflowState.completedStages?.[s.id],
												);
												const branchStepRowId =
													!alreadyDone && runnerCtx
														? await runnerCtx.runtime.journal.startStep({
																runId: allRunId,
																stepId: s.id,
																stepType: "probe",
																input: null,
															})
														: undefined;
												try {
													cursor = await s.execute({
														...rawCtx,
														state: {
															...(rawCtx.state ?? {}),
															workflowState: liveWorkflowState,
														},
														setWorkflowState: updateLiveWorkflowState,
														data: cursor,
														getInitData: () => rawCtx.initialInput,
													});
													if (branchStepRowId && runnerCtx) {
														const wasSkipped = Boolean(
															liveWorkflowState.completedStages?.[s.id]
																?.skipped,
														);
														await runnerCtx.runtime.journal.finishStep(
															branchStepRowId,
															wasSkipped ? "skipped" : "success",
															wasSkipped ? undefined : { output: cursor },
														);
													}
												} catch (stepErr) {
													if (branchStepRowId && runnerCtx) {
														if (isWorkflowControlSignal(stepErr)) {
															await runnerCtx.runtime.journal.finishStep(
																branchStepRowId,
																"suspended",
															);
														} else {
															await runnerCtx.runtime.journal.finishStep(
																branchStepRowId,
																"error",
																{
																	error:
																		stepErr instanceof Error
																			? stepErr.message
																			: String(stepErr),
																},
															);
														}
													}
													throw stepErr;
												}
											}
											branchOutputs[branchKey] = cursor;
										} catch (err) {
											if (isWorkflowControlSignal(err)) {
												suspendedSignal ??= err;
												return;
											}
											firstError ??= err;
										}
									}),
								);

								if (suspendedSignal) throw suspendedSignal;
								if (firstError) throw firstError;

								rawCtx.setWorkflowState?.((prev) => ({
									...(prev ?? {}),
									completedStages: {
										...stripLegacyCompletedOutputs(prev?.completedStages),
										[stageId]: { skipped: false },
										...(localId !== stageId
											? { [localId]: { skipped: false, refStepId: stageId } }
											: {}),
									},
								}));
								return branchOutputs;
							},
						});
						continue;
					}

					if (op.op === "step") {
						const stageId = prefix ? `${prefix}/${op.id}` : op.id;
						const localId = op.id;
						targetChain.andThen({
							id: stageId,
							name: op.name ?? stageId,
							execute: async (rawCtx: {
								data: unknown;
								initialInput: unknown;
								state?: {
									executionId?: string;
									workflowState?: DurablePipelineItemState;
								};
								setWorkflowState?: (
									u: (
										p: DurablePipelineItemState | undefined,
									) => DurablePipelineItemState,
								) => void;
							}) => {
								const wfState = rawCtx.state?.workflowState ?? {};
								const runId =
									currentScope()?.runId ??
									rawCtx.state?.executionId ??
									"unknown-run";
								const {
									itemKey: activeStepItemKey,
									itemToken: activeStepItemToken,
								} = resolveItemIdentity(runId);
								if (wfState.completedStages?.[stageId]) {
									runnerCtx?.waveCoordinator?.markStagePassed(
										activeStepItemToken,
										stageId,
									);
									return await hydrateStageFromJournal(runId, wfState, stageId);
								}
								const startedAtMs = Date.now();
								if (runnerCtx) {
									await runnerCtx.runtime.journal.startPipelineStage({
										pipelineRunId: runnerCtx.pipelineRunId,
										runId,
										itemKey: activeStepItemKey,
										stageId,
										nodeKind: "step",
									});
								}
								try {
									const out = await runWithLazyStepContext(
										runId,
										wfState,
										rawCtx.data,
										rawCtx.initialInput,
										op.execute,
									);
									if (runnerCtx) {
										await runnerCtx.runtime.journal.finishPipelineStage({
											pipelineRunId: runnerCtx.pipelineRunId,
											runId,
											itemKey: activeStepItemKey,
											stageId,
											nodeKind: "step",
											status: "done",
											durationMs: Date.now() - startedAtMs,
										});
									}
									runnerCtx?.waveCoordinator?.markStagePassed(
										activeStepItemToken,
										stageId,
									);
									rawCtx.setWorkflowState?.((prev) => ({
										...(prev ?? {}),
										completedStages: {
											...stripLegacyCompletedOutputs(prev?.completedStages),
											[stageId]: { skipped: false },
											...(localId !== stageId
												? {
														[localId]: {
															skipped: false,
															refStepId: stageId,
														},
													}
												: {}),
										},
									}));
									return out;
								} catch (err) {
									if (runnerCtx && !isWorkflowControlSignal(err)) {
										await runnerCtx.runtime.journal.finishPipelineStage({
											pipelineRunId: runnerCtx.pipelineRunId,
											runId,
											itemKey: activeStepItemKey,
											stageId,
											nodeKind: "step",
											status: "error",
											error: err instanceof Error ? err.message : String(err),
											durationMs: Date.now() - startedAtMs,
										});
									}
									throw err;
								}
							},
						});
					}
				}
			};

			appendSequence(chain, pipeline.stages);

			const rawChainSteps = (
				chain as unknown as {
					steps?: Array<{
						id?: string;
						execute?: (ctx: {
							state?: { workflowState?: DurablePipelineItemState };
							setWorkflowState?: (
								updater: (
									prev: DurablePipelineItemState | undefined,
								) => DurablePipelineItemState,
							) => void;
						}) => Promise<unknown>;
					}>;
				}
			).steps;
			const terminalStep =
				Array.isArray(rawChainSteps) && rawChainSteps.length > 0
					? rawChainSteps[rawChainSteps.length - 1]
					: undefined;
			if (terminalStep && typeof terminalStep.execute === "function") {
				const origTerminalExecute = terminalStep.execute.bind(terminalStep);
				const outputStageId = (terminalStep.id ?? "").replace(/::__exit$/, "");
				terminalStep.execute = async (rawTerminalCtx) => {
					const finalOutput = await origTerminalExecute(rawTerminalCtx);
					const liveCompleted =
						rawTerminalCtx.state?.workflowState?.completedStages;
					if (liveCompleted) {
						for (const k of Object.keys(liveCompleted)) {
							if (k !== outputStageId) {
								delete liveCompleted[k];
							}
						}
					}
					rawTerminalCtx.setWorkflowState?.((prev) => {
						if (!prev?.completedStages) return prev ?? {};
						const retained = outputStageId
							? prev.completedStages[outputStageId]
							: undefined;
						for (const k of Object.keys(prev.completedStages)) {
							if (k !== outputStageId) {
								delete prev.completedStages[k];
							}
						}
						return {
							...prev,
							completedStages:
								outputStageId && retained ? { [outputStageId]: retained } : {},
						};
					});
					return finalOutput;
				};
			}

			return chain;
		},
	});

	return {
		id: pipeline.id,
		version: pipeline.version,
		description: pipeline.description,
		sourceHash: pipeline.sourceHash,
		definitionKind: "pipeline",
		customGraph: pipeline.graph,
		workflow: itemWorkflow as never,
		content: () => ({
			id: pipeline.id,
			name: pipeline.name ?? pipeline.id,
			version: String(pipeline.version),
			execution: {
				mode: pipeline.execution?.mode ?? "settle",
				onCheckFail: pipeline.execution?.onCheckFail ?? "block",
				...(pipeline.execution?.haltOnSuspend ? { haltOnSuspend: true } : {}),
			},
			graph: pipeline.graph,
			childProbes: collectPipelineProbes(pipeline).map((cp) => ({
				id: cp.id,
				version: String(cp.version),
				...(cp.sourceHash
					? { sourceHash: cp.sourceHash }
					: cp.content
						? {
								contentHash: contentHash(
									cp.content() as Record<string, unknown>,
								),
							}
						: {}),
			})),
		}),
		...(pipeline.prepareInput ? { prepareInput: pipeline.prepareInput } : {}),
		...(pipeline.evaluate ? { evaluate: pipeline.evaluate } : {}),
	};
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
	/** Enable async batch execution (`true`) or detach after submitting the first wave (`"detach"`). */
	batch?: boolean | "detach";
	/** Optional explicit `BatchTransport` override (e.g. `$0` `createMockBatchTransport()` in tests/selftests). */
	batchTransportOverride?: BatchTransport;
	/** Re-run subset of items from a previous `pipelineRunId` matching optional stage/reason/status filters. */
	fromPipelineRunId?: string;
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
		suspended: number;
		error: number;
		aborted: number;
		running: number;
	};
	items: PipelineCampaignItemSummary[];
}

function gitSha(): string | undefined {
	try {
		return execSync("git rev-parse --short HEAD", {
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString()
			.trim();
	} catch {
		return undefined;
	}
}

async function resolvePipelineItems(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: RunPipelineOptions,
): Promise<PipelineItem[]> {
	let subsetKeys: Set<string> | undefined;
	if (options.fromPipelineRunId) {
		const args: Array<string> = [options.fromPipelineRunId];
		const clauses = ["r.pipeline_run_id = ?"];
		if (
			options.filterStageId ||
			options.filterReasonCode ||
			options.filterStatus
		) {
			const stageClauses = [
				"psr.pipeline_run_id = r.pipeline_run_id",
				"psr.run_id = r.run_id",
			];
			if (options.filterStageId) {
				stageClauses.push("psr.stage_id = ?");
				args.push(options.filterStageId);
			}
			if (options.filterStatus) {
				stageClauses.push("psr.status = ?");
				args.push(options.filterStatus);
			}
			if (options.filterReasonCode) {
				stageClauses.push("json_extract(psr.suspend_json, '$.reasonCode') = ?");
				args.push(options.filterReasonCode);
			}
			clauses.push(
				`EXISTS (SELECT 1 FROM pipeline_stage_results psr WHERE ${stageClauses.join(" AND ")})`,
			);
		}
		const rows = (
			await runtime.client.execute({
				sql: `SELECT DISTINCT r.item_key FROM runs r WHERE ${clauses.join(" AND ")}`,
				args,
			})
		).rows;
		subsetKeys = new Set(
			rows
				.map((r) => (r.item_key ? String(r.item_key) : ""))
				.filter((k) => k.length > 0),
		);
	}

	const combinedOnly =
		options.only && subsetKeys
			? options.only.filter((k) => subsetKeys?.has(k))
			: (options.only ?? (subsetKeys ? [...subsetKeys] : undefined));

	if (pipeline.prepareItems) {
		const loaded = await pipeline.prepareItems({
			datasetPath: options.datasetRef,
			limit: options.limit,
			only: combinedOnly,
		});
		const filtered = combinedOnly
			? loaded.filter((item) => combinedOnly.includes(item.key))
			: loaded;
		return options.limit !== undefined
			? filtered.slice(0, options.limit)
			: filtered;
	}

	if (pipeline.prepareInput) {
		const single = await pipeline.prepareInput({
			datasetPath: options.datasetRef,
			limit: options.limit,
			only: combinedOnly,
		});
		const key = path.basename(options.datasetRef) || "item-0";
		return [{ key, label: key, input: single }];
	}

	return [
		{
			key: "item-0",
			label: options.datasetRef,
			input: {
				datasetPath: options.datasetRef,
				...(options.limit !== undefined ? { limit: options.limit } : {}),
			},
		},
	];
}

async function computeAndPersistCampaignRollup(
	runtime: ProbeRuntime,
	pipelineRunId: string,
): Promise<{
	status: PipelineRunStatus;
	counts: PipelineRunSummary["counts"];
	costUsd: number;
}> {
	const [itemRowsRes, stageCostRes, waitingStageRes, openBatchRes] =
		await Promise.all([
			runtime.client.execute({
				sql: `SELECT r.run_id, r.status, r.stats_json, r.suspend_json
				      FROM runs r
				      JOIN pipeline_runs pr ON pr.pipeline_run_id = r.pipeline_run_id
				      WHERE r.pipeline_run_id = ? AND r.probe_id = pr.pipeline_id`,
				args: [pipelineRunId],
			}),
			runtime.client.execute({
				sql: "SELECT COALESCE(SUM(cost_usd), 0) AS stage_cost FROM pipeline_stage_results WHERE pipeline_run_id = ?",
				args: [pipelineRunId],
			}),
			runtime.client.execute({
				sql: "SELECT DISTINCT run_id FROM pipeline_stage_results WHERE pipeline_run_id = ? AND status = 'waiting_batch'",
				args: [pipelineRunId],
			}),
			runtime.client.execute({
				sql: `SELECT COUNT(*) AS open_jobs FROM batch_jobs
				      WHERE pipeline_run_id = ?
				        AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
				args: [pipelineRunId],
			}),
		]);
	const rows = itemRowsRes.rows;
	const waitingRunIds = new Set(
		waitingStageRes.rows.map((r) => String(r.run_id)),
	);
	const openBatchJobs = Number(openBatchRes.rows[0]?.open_jobs ?? 0);

	let waitingBatchCount = 0;
	const counts: PipelineRunSummary["counts"] = {
		done: 0,
		suspended: 0,
		error: 0,
		aborted: 0,
		running: 0,
	};
	let runStatsCost = 0;

	for (const row of rows) {
		const rid = String(row.run_id ?? "");
		const st = String(row.status);
		let isWaitingBatchItem = waitingRunIds.has(rid);
		if (!isWaitingBatchItem && st === "suspended" && row.suspend_json) {
			try {
				const snap = JSON.parse(String(row.suspend_json)) as {
					reasonCode?: unknown;
				};
				if (snap.reasonCode === "waiting_batch") {
					isWaitingBatchItem = true;
				}
			} catch {
				// ignore malformed suspend_json
			}
		}

		if (st === "done") counts.done += 1;
		else if (isWaitingBatchItem) waitingBatchCount += 1;
		else if (st === "suspended") counts.suspended += 1;
		else if (st === "error") counts.error += 1;
		else if (st === "aborted") counts.aborted += 1;
		else counts.running += 1;

		if (row.stats_json) {
			try {
				const parsed = JSON.parse(String(row.stats_json)) as {
					usage?: { cost?: number };
				};
				if (typeof parsed.usage?.cost === "number") {
					runStatsCost += parsed.usage.cost;
				}
			} catch {
				// ignore malformed stats
			}
		}
	}
	if (waitingBatchCount > 0) {
		counts.waitingBatch = waitingBatchCount;
	}
	const stageCost = Number(stageCostRes.rows[0]?.stage_cost ?? 0);
	const costUsd = stageCost > 0 ? stageCost : runStatsCost;

	const status: PipelineRunStatus =
		counts.running > 0
			? "running"
			: waitingBatchCount > 0 || openBatchJobs > 0
				? "waiting_batch"
				: counts.suspended > 0
					? "suspended"
					: counts.error > 0
						? "error"
						: counts.aborted > 0
							? "aborted"
							: "done";

	await runtime.journal.updatePipelineRunStatus(pipelineRunId, status, {
		stats: {
			counts,
			total: rows.length,
			costUsd: Math.round(costUsd * 10000) / 10000,
		},
		finished:
			status !== "running" &&
			status !== "waiting_batch" &&
			status !== "suspended",
	});

	return { status, counts, costUsd };
}

async function runAdaptiveItemWindow<TItem>(options: {
	items: readonly TItem[];
	maxInFlight: number;
	shouldStopLaunching?: () => boolean;
	executeItem: (
		item: TItem,
		idx: number,
	) => Promise<{
		rateLimitedRetries?: number;
		error?: unknown;
		status?: string;
	}>;
}): Promise<void> {
	const { items, shouldStopLaunching, executeItem } = options;
	if (items.length === 0) return;
	const maxLimit = Math.max(1, Math.min(options.maxInFlight, items.length));
	let activeLimit = maxLimit;
	let successCredit = 0;
	let inFlight = 0;
	let cursor = 0;

	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const pump = () => {
			if (settled) return;
			while (
				cursor < items.length &&
				inFlight < activeLimit &&
				!(shouldStopLaunching?.() ?? false)
			) {
				const idx = cursor;
				const item = items[idx] as TItem;
				cursor += 1;
				inFlight += 1;
				executeItem(item, idx)
					.then((outcome) => {
						inFlight -= 1;
						if (
							(outcome.rateLimitedRetries ?? 0) > 0 ||
							(outcome.error !== undefined && isRateLimitError(outcome.error))
						) {
							activeLimit = Math.max(1, Math.floor(activeLimit / 2));
							successCredit = 0;
						} else if (outcome.status === "done") {
							successCredit += 1;
							if (successCredit >= 10) {
								successCredit -= 10;
								activeLimit = Math.min(maxLimit, activeLimit + 1);
							}
						}
						pump();
					})
					.catch((err) => {
						inFlight -= 1;
						if (!settled) {
							settled = true;
							reject(err);
						}
					});
			}
			if (
				!settled &&
				inFlight === 0 &&
				(cursor >= items.length || (shouldStopLaunching?.() ?? false))
			) {
				settled = true;
				resolve();
			}
		};
		pump();
	});
}

/** Execute a `PipelineDefinition` across 1 or N items with `aqven.config.ts`-governed concurrency, per-stage evaluation, and HITL support. */
export async function runPipeline(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: RunPipelineOptions,
	probesDir?: string,
): Promise<PipelineRunSummary> {
	const effectivePipeline: PipelineDefinition = {
		...pipeline,
		execution: {
			...pipeline.execution,
			...(options.mode ? { mode: options.mode } : {}),
			...(options.onCheckFail ? { onCheckFail: options.onCheckFail } : {}),
		},
	};
	const mode = effectivePipeline.execution?.mode ?? "settle";
	const onCheckFail = effectivePipeline.execution?.onCheckFail ?? "block";
	const haltOnSuspend = effectivePipeline.execution?.haltOnSuspend ?? false;

	const policy = resolvePolicy({ cli: options.policyOverride });
	const registrationProbe = compilePipelineItemProbe(effectivePipeline);
	const { probeHash: pipelineHash } = await runtime.prepareProbeWorkflow(
		registrationProbe,
		{
			policy,
			modelOverride: options.modelOverride,
		},
	);

	if (options.kind === "full" && !options.force) {
		const doneSmoke = await runtime.client.execute({
			sql: `SELECT pipeline_run_id FROM pipeline_runs
			      WHERE pipeline_hash = ? AND kind = 'smoke' AND status = 'done'
			        AND dataset_ref = ?
			      ORDER BY started_at DESC LIMIT 1`,
			args: [pipelineHash, options.datasetRef],
		});
		if (doneSmoke.rows.length === 0) {
			throw new SmokeGateError(effectivePipeline.id);
		}
	}

	const items = await resolvePipelineItems(runtime, effectivePipeline, options);
	if (items.length === 0) {
		throw new Error(
			`Pipeline "${effectivePipeline.id}" prepared 0 items from "${options.datasetRef}"`,
		);
	}

	const projectConfig =
		runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
	const baseMaxInFlight = resolveWorkflowMaxInFlight(projectConfig);
	const baseBatchConfig = projectConfig?.batch ?? {};
	const effectiveBatchConfig: AqvenBatchConfig = options.batchTransportOverride
		? {
				...baseBatchConfig,
				transports: {
					...(baseBatchConfig.transports ?? {}),
					[options.batchTransportOverride.id]: options.batchTransportOverride,
				},
				defaultTransport:
					baseBatchConfig.defaultTransport ?? options.batchTransportOverride.id,
			}
		: baseBatchConfig;

	const rawBatchMode =
		options.batch ??
		effectivePipeline.execution?.batch ??
		Boolean(options.batchTransportOverride);
	const hasAnyBatchTransport =
		Boolean(options.batchTransportOverride) ||
		Boolean(
			effectiveBatchConfig.transports &&
				Object.keys(effectiveBatchConfig.transports).length > 0,
		);
	const batchActive =
		(rawBatchMode === true ||
			rawBatchMode === "auto" ||
			rawBatchMode === "detach") &&
		hasAnyBatchTransport;
	const isDetachBatch = rawBatchMode === "detach";
	const maxInFlight = batchActive
		? (effectiveBatchConfig.waveMaxItems ?? Math.max(baseMaxInFlight, 256))
		: baseMaxInFlight;
	const pollIntervalMs = Math.max(
		10,
		effectiveBatchConfig.pollIntervalMs ?? 15_000,
	);

	const evaluateEmbedder =
		runtime.embedder ??
		(() => {
			const rawEmbedder = projectEmbedderOf(projectConfig);
			return rawEmbedder
				? createCachedEmbedder(runtime.client, rawEmbedder)
				: undefined;
		})();

	const pipelineRunId = await runtime.journal.startPipelineRun({
		pipelineHash,
		pipelineId: effectivePipeline.id,
		kind: options.kind,
		datasetRef: options.datasetRef,
		mode,
		onCheckFail,
		concurrency: Math.min(maxInFlight, items.length),
		itemsTotal: items.length,
		parentPipelineRunId: options.fromPipelineRunId,
		gitSha: gitSha(),
	});

	const results: Array<PipelineCampaignItemSummary | undefined> = new Array(
		items.length,
	);
	let stopLaunching = false;

	if (!batchActive) {
		await runAdaptiveItemWindow({
			items,
			maxInFlight,
			shouldStopLaunching: () => stopLaunching,
			executeItem: async (item, idx) => {
				const itemProbe = compilePipelineItemProbe(effectivePipeline, {
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId,
					datasetRef: options.datasetRef,
					kind: options.kind,
					itemKey: item.key,
					itemLabel: item.label ?? item.key,
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
					evaluateEmbedder,
				});
				const summary = await runtime.runProbe(itemProbe, {
					datasetRef: options.datasetRef,
					input: item.input,
					kind: options.kind,
					force: options.force,
					skipSmokeGate: true,
					skipLifecycleHooks: true,
					pipelineRunId,
					pipelineId: effectivePipeline.id,
					itemKey: item.key,
					itemLabel: item.label ?? item.key,
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
				});
				if (summary.status !== "suspended") {
					runtime.releaseExecution?.(summary.runId);
				}
				results[idx] = {
					itemKey: item.key,
					itemLabel: item.label ?? item.key,
					runId: summary.runId,
					status: summary.status,
					...(summary.error ? { error: summary.error } : {}),
					...(summary.suspension ? { suspension: summary.suspension } : {}),
				};
				if (summary.status === "error" && mode === "fail_fast") {
					stopLaunching = true;
				}
				if (summary.status === "suspended" && haltOnSuspend) {
					stopLaunching = true;
				}
				return {
					status: summary.status,
					error: summary.error,
					rateLimitedRetries: summary.rateLimitedRetries,
				};
			},
		});
	} else {
		// Batch Wave Execution: process items in wave slices of `maxInFlight` (default 256)
		// with a shared `CampaignWaveCoordinator` so staggered sync upstream stages
		// converge at each batch stage barrier and submit 1 coalesced batch job per wave!
		const sliceSize = Math.max(1, maxInFlight);
		for (
			let offset = 0;
			offset < items.length && !stopLaunching;
			offset += sliceSize
		) {
			const slice = items.slice(offset, offset + sliceSize);
			const waveCoordinator = new CampaignWaveCoordinator({
				runtime,
				pipelineRunId,
				pipelineId: effectivePipeline.id,
				batchConfig: effectiveBatchConfig,
				transportOverride: options.batchTransportOverride,
				detach: isDetachBatch,
				pollIntervalMs,
			});
			const tokens = slice.map(
				(item, relIdx) => `${offset + relIdx}::${item.key}`,
			);
			for (const tok of tokens) {
				waveCoordinator.registerActiveItem(tok);
			}

			await Promise.all(
				slice.map(async (item, relIdx) => {
					const idx = offset + relIdx;
					const itemToken = tokens[relIdx] as string;
					try {
						const itemProbe = compilePipelineItemProbe(effectivePipeline, {
							runtime,
							pipeline: effectivePipeline,
							pipelineRunId,
							datasetRef: options.datasetRef,
							kind: options.kind,
							itemKey: item.key,
							itemLabel: item.label ?? item.key,
							itemToken,
							waveCoordinator,
							modelOverride: options.modelOverride,
							policyOverride: options.policyOverride,
							evaluateEmbedder,
						});
						const summary = await runtime.runProbe(itemProbe, {
							datasetRef: options.datasetRef,
							input: item.input,
							kind: options.kind,
							force: options.force,
							skipSmokeGate: true,
							skipLifecycleHooks: true,
							pipelineRunId,
							pipelineId: effectivePipeline.id,
							itemKey: item.key,
							itemLabel: item.label ?? item.key,
							modelOverride: options.modelOverride,
							policyOverride: options.policyOverride,
						});
						if (summary.status !== "suspended") {
							runtime.releaseExecution?.(summary.runId);
						}
						results[idx] = {
							itemKey: item.key,
							itemLabel: item.label ?? item.key,
							runId: summary.runId,
							status: summary.status,
							...(summary.error ? { error: summary.error } : {}),
							...(summary.suspension ? { suspension: summary.suspension } : {}),
						};
						if (summary.status === "error" && mode === "fail_fast") {
							stopLaunching = true;
						}
						if (
							summary.status === "suspended" &&
							summary.suspension?.reasonCode !== "waiting_batch" &&
							haltOnSuspend
						) {
							stopLaunching = true;
						}
					} finally {
						waveCoordinator.removeActiveItem(itemToken);
					}
				}),
			);
		}
	}

	const { status, counts } = await computeAndPersistCampaignRollup(
		runtime,
		pipelineRunId,
	);

	return {
		pipelineRunId,
		pipelineId: effectivePipeline.id,
		pipelineHash,
		status,
		mode,
		onCheckFail,
		itemsTotal: items.length,
		counts,
		items: results.filter(
			(entry): entry is PipelineCampaignItemSummary => entry !== undefined,
		),
	};
}

export interface ResumePipelineHitlOptions {
	pipelineRunId: string;
	action?: string;
	resumeData?: unknown;
	stageId?: string;
	reasonCode?: string;
	itemKeys?: string[];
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

/**
 * Bulk-resume suspended items inside a `pipeline_run` filtered optionally by
 * `stageId`, `reasonCode`, or `itemKeys`.
 */
export async function resumePipelineHitl(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: ResumePipelineHitlOptions,
	probesDir?: string,
): Promise<ResumePipelineHitlSummary> {
	const campaignRow = (
		await runtime.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id, dataset_ref, kind, concurrency
			      FROM pipeline_runs WHERE pipeline_run_id = ?`,
			args: [options.pipelineRunId],
		})
	).rows[0];
	if (!campaignRow) {
		throw new Error(`Pipeline run not found: ${options.pipelineRunId}`);
	}
	if (String(campaignRow.pipeline_id) !== pipeline.id) {
		throw new Error(
			`Pipeline run ${options.pipelineRunId} belongs to "${String(campaignRow.pipeline_id)}", not "${pipeline.id}"`,
		);
	}

	const rows = (
		await runtime.client.execute({
			sql: `SELECT run_id, item_key, item_label, suspend_json
			      FROM runs
			      WHERE pipeline_run_id = ? AND probe_id = ? AND status = 'suspended'
			      ORDER BY started_at`,
			args: [options.pipelineRunId, pipeline.id],
		})
	).rows;

	const itemKeyFilter =
		options.itemKeys && options.itemKeys.length > 0
			? new Set(options.itemKeys)
			: undefined;

	const matching = rows.filter((row) => {
		const itemKey = String(row.item_key ?? "");
		if (itemKeyFilter && !itemKeyFilter.has(itemKey)) return false;
		let snap: Record<string, unknown> = {};
		if (row.suspend_json) {
			try {
				snap = JSON.parse(String(row.suspend_json)) as Record<string, unknown>;
			} catch {
				snap = {};
			}
		}
		if (snap.reasonCode === "waiting_batch") return false;
		if (!options.stageId && !options.reasonCode) return true;
		if (options.stageId && snap.stageId !== options.stageId) return false;
		if (options.reasonCode && snap.reasonCode !== options.reasonCode) {
			return false;
		}
		return true;
	});

	if (matching.length > 0) {
		await runtime.journal.updatePipelineRunStatus(
			options.pipelineRunId,
			"running",
		);
	}

	const projectConfig = (await loadAqvenConfig(probesDir)) ?? undefined;
	const maxInFlight = resolveWorkflowMaxInFlight(projectConfig);
	const evaluateEmbedder =
		runtime.embedder ??
		(() => {
			const rawEmbedder = projectEmbedderOf(projectConfig);
			return rawEmbedder
				? createCachedEmbedder(runtime.client, rawEmbedder)
				: undefined;
		})();

	const itemMetaByRunId = new Map<
		string,
		{ itemKey: string; itemLabel?: string }
	>();
	for (const row of matching) {
		const rid = String(row.run_id);
		const ik = String(row.item_key ?? rid);
		itemMetaByRunId.set(rid, {
			itemKey: ik,
			itemLabel: String(row.item_label ?? ik),
		});
	}

	const resumedItems: Array<PipelineCampaignItemSummary | undefined> =
		new Array(matching.length);

	await runAdaptiveItemWindow({
		items: matching,
		maxInFlight,
		executeItem: async (row, idx) => {
			const runId = String(row.run_id);
			const itemKey = String(row.item_key ?? runId);
			const itemLabel = String(row.item_label ?? itemKey);

			const itemProbe = compilePipelineItemProbe(pipeline, {
				runtime,
				pipeline,
				pipelineRunId: options.pipelineRunId,
				datasetRef: String(campaignRow.dataset_ref ?? ""),
				kind: String(campaignRow.kind ?? "smoke") as RunKind,
				itemKey,
				itemLabel,
				itemMetaByRunId,
				modelOverride: options.modelOverride,
				policyOverride: options.policyOverride,
				evaluateEmbedder,
			});

			const summary = await runtime.resumeHitlProbe(itemProbe, {
				runId,
				action: options.action,
				resumeData: options.resumeData,
				skipLifecycleHooks: true,
				modelOverride: options.modelOverride,
				policyOverride: options.policyOverride,
			});

			if (summary.status !== "suspended") {
				runtime.releaseExecution?.(summary.runId);
			}
			resumedItems[idx] = {
				itemKey,
				itemLabel,
				runId: summary.runId,
				status: summary.status,
				...(summary.error ? { error: summary.error } : {}),
				...(summary.suspension ? { suspension: summary.suspension } : {}),
			};

			return {
				status: summary.status,
				error: summary.error,
				rateLimitedRetries: summary.rateLimitedRetries,
			};
		},
	});

	const { status, counts } = await computeAndPersistCampaignRollup(
		runtime,
		options.pipelineRunId,
	);

	return {
		pipelineRunId: options.pipelineRunId,
		pipelineId: pipeline.id,
		matchedCount: matching.length,
		status,
		counts,
		resumedItems: resumedItems.filter(
			(item): item is PipelineCampaignItemSummary => item !== undefined,
		),
	};
}

export interface RetryPipelineRunOptions {
	pipelineRunId: string;
	stageId?: string;
	itemKeys?: string[];
	forceDanger?: boolean;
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

interface TopLevelStepStageMapping {
	stepId: string;
	stageIds: string[];
	containerId?: string;
}

function collectLeafStageIds(
	ops: readonly InternalStageOp[],
	prefix = "",
): string[] {
	const out: string[] = [];
	for (const op of ops) {
		const sid = prefix ? `${prefix}/${op.id}` : op.id;
		if (op.op === "probe" || op.op === "step") {
			out.push(sid);
		} else if (op.op === "all") {
			for (const branchOps of Object.values(op.branches)) {
				out.push(...collectLeafStageIds(branchOps, prefix));
			}
		} else if (op.op === "pipeline") {
			if (op.pipeline.stages.length === 0) {
				out.push(sid);
			} else {
				out.push(...collectLeafStageIds(op.pipeline.stages, sid));
			}
		}
	}
	return out;
}

function collectTopLevelStepStageMap(
	ops: readonly InternalStageOp[],
	prefix = "",
): TopLevelStepStageMapping[] {
	const out: TopLevelStepStageMapping[] = [];
	for (const op of ops) {
		const sid = prefix ? `${prefix}/${op.id}` : op.id;
		if (op.op === "probe" || op.op === "step") {
			out.push({ stepId: sid, stageIds: [sid] });
		} else if (op.op === "all") {
			out.push({
				stepId: sid,
				stageIds: collectLeafStageIds([op], prefix),
				containerId: sid,
			});
		} else if (op.op === "pipeline") {
			if (op.adapt || op.when) {
				out.push({
					stepId: `${sid}::__entry`,
					stageIds: [],
					containerId: sid,
				});
			}
			out.push(...collectTopLevelStepStageMap(op.pipeline.stages, sid));
			out.push({
				stepId: `${sid}::__exit`,
				stageIds: [],
				containerId: sid,
			});
		}
	}
	return out;
}

function expandTransitiveDownstreamStages(
	graph: PipelineGraph,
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

function eventStepIndexOf(event: unknown): number | undefined {
	if (!isPlainRecord(event)) return undefined;
	if (
		typeof event.stepIndex === "number" &&
		Number.isInteger(event.stepIndex)
	) {
		return event.stepIndex;
	}
	if (!isPlainRecord(event.metadata)) return undefined;
	const raw = event.metadata.stepIndex;
	const parsed = typeof raw === "string" ? Number(raw) : raw;
	return typeof parsed === "number" && Number.isInteger(parsed)
		? parsed
		: undefined;
}

function eventStepIdOf(event: unknown): string | undefined {
	if (!isPlainRecord(event)) return undefined;
	if (typeof event.stepId === "string" && event.stepId.length > 0) {
		return event.stepId;
	}
	if (!isPlainRecord(event.metadata)) return undefined;
	const raw = event.metadata.stepId;
	return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function hasHistoricalVoltAgentSnapshot(
	sourceState: WorkflowStateEntry,
	stepId: string,
	stepIndex: number,
): boolean {
	const checkpoint = isPlainRecord(
		sourceState.metadata?.__voltagent_restart_checkpoint,
	)
		? sourceState.metadata.__voltagent_restart_checkpoint
		: undefined;
	const stepData = isPlainRecord(checkpoint?.stepData)
		? checkpoint.stepData
		: {};
	if (isPlainRecord(stepData[stepId])) return true;
	const events = Array.isArray(sourceState.events) ? sourceState.events : [];
	return events.some((candidate) => {
		if (!isPlainRecord(candidate) || candidate.type !== "step-complete") {
			return false;
		}
		return (
			eventStepIndexOf(candidate) === stepIndex ||
			eventStepIdOf(candidate) === stepId ||
			candidate.from === stepId ||
			candidate.name === stepId
		);
	});
}

async function readHydratedStepOutput(
	runtime: ProbeRuntime,
	runId: string,
	probeId: string,
	stepId: string,
	probesDir?: string,
): Promise<{ found: boolean; value: unknown }> {
	const res = await runtime.client.execute({
		sql: `SELECT output_json FROM steps
		      WHERE run_id = ? AND step_id = ? AND status = 'success'
		      ORDER BY rowid DESC LIMIT 1`,
		args: [runId, stepId],
	});
	const row = res.rows[0];
	if (!row || row.output_json === null || row.output_json === undefined) {
		return { found: false, value: undefined };
	}
	const parsed = JSON.parse(String(row.output_json)) as unknown;
	if (
		isPlainRecord(parsed) &&
		parsed.truncated === true &&
		typeof parsed.file === "string"
	) {
		const relFile = parsed.file;
		const candidates = path.isAbsolute(relFile)
			? [relFile]
			: [
					path.resolve(".aqven", "runs", probeId, relFile),
					...(probesDir
						? [
								path.resolve(
									probesDir,
									"..",
									".aqven",
									"runs",
									probeId,
									relFile,
								),
								path.resolve(
									probesDir,
									"..",
									"..",
									".aqven",
									"runs",
									probeId,
									relFile,
								),
							]
						: []),
					path.resolve(relFile),
				];
		for (const candidate of candidates) {
			try {
				const text = await readFile(candidate, "utf8");
				return { found: true, value: JSON.parse(text) };
			} catch {
				// try next candidate
			}
		}
		throw new Error(
			`Cannot hydrate stage "${stepId}" for run ${runId}: external step output file "${relFile}" not found`,
		);
	}
	return { found: true, value: parsed };
}

/**
 * In-place stage-checkpoint retry for failed/aborted (or explicitly targeted `--stage` + `--items`)
 * items of an existing `pipeline_run` without re-executing completed upstream or sibling `andAll` stages.
 */
export async function retryPipelineRun(
	runtime: ProbeRuntime,
	pipeline: PipelineDefinition,
	options: RetryPipelineRunOptions,
	probesDir?: string,
): Promise<RetryPipelineRunSummary> {
	const campaignRow = (
		await runtime.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id, pipeline_hash, dataset_ref,
			             kind, status, mode, on_check_fail
			      FROM pipeline_runs WHERE pipeline_run_id = ?`,
			args: [options.pipelineRunId],
		})
	).rows[0];
	if (!campaignRow) {
		throw new Error(`Pipeline run not found: ${options.pipelineRunId}`);
	}
	if (String(campaignRow.pipeline_id) !== pipeline.id) {
		throw new Error(
			`Pipeline run ${options.pipelineRunId} belongs to "${String(campaignRow.pipeline_id)}", not "${pipeline.id}"`,
		);
	}
	const retryLeaseInspection = await inspectPipelineRunningLeases(
		runtime.client,
		options.pipelineRunId,
		pipeline.id,
	);
	if (retryLeaseInspection.liveRunIds.length > 0) {
		throw new Error(
			`Pipeline run ${options.pipelineRunId} is currently running; wait for active items to settle before retrying`,
		);
	}
	if (retryLeaseInspection.orphanedRunIds.length > 0) {
		await finalizeOrphanedPipelineItemRuns(
			runtime.client,
			options.pipelineRunId,
			retryLeaseInspection.orphanedRunIds,
			"owner process exited before pipeline retry",
		);
	}
	if (String(campaignRow.status) === "running") {
		await computeAndPersistCampaignRollup(runtime, options.pipelineRunId);
	}

	const campaignMode = String(
		campaignRow.mode ?? pipeline.execution?.mode ?? "settle",
	) as PipelineExecutionMode;
	const campaignOnCheckFail = String(
		campaignRow.on_check_fail ?? pipeline.execution?.onCheckFail ?? "block",
	) as StageCheckPolicy;
	const haltOnSuspend = pipeline.execution?.haltOnSuspend ?? false;

	const effectivePipeline: PipelineDefinition = {
		...pipeline,
		execution: {
			...pipeline.execution,
			mode: campaignMode,
			onCheckFail: campaignOnCheckFail,
		},
	};

	const policy = resolvePolicy({ cli: options.policyOverride });
	const registrationProbe = compilePipelineItemProbe(effectivePipeline);
	const { probeHash: livePipelineHash } = await runtime.prepareProbeWorkflow(
		registrationProbe,
		{
			policy,
			modelOverride: options.modelOverride,
		},
	);

	const storedPipelineHash = String(campaignRow.pipeline_hash);
	const hashMismatch = livePipelineHash !== storedPipelineHash;
	if (hashMismatch && !options.forceDanger) {
		throw new Error(
			`pipeline_hash mismatch for pipeline_run ${options.pipelineRunId}: stored ${storedPipelineHash}, current ${livePipelineHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
		);
	}

	const nodeById = new Map(
		effectivePipeline.graph.nodes.map((node) => [node.id, node]),
	);
	let explicitStageEvicted = new Set<string>();
	const evictedContainerIds = new Set<string>();
	if (options.stageId !== undefined) {
		if (nodeById.has(options.stageId)) {
			explicitStageEvicted = expandTransitiveDownstreamStages(
				effectivePipeline.graph,
				[options.stageId],
			);
		} else {
			const groupNodes = effectivePipeline.graph.nodes.filter(
				(n) =>
					n.branchGroup === options.stageId ||
					n.parentPipelineStageId === options.stageId ||
					(n.parentPipelineStageId?.startsWith(`${options.stageId}/`) ?? false),
			);
			if (groupNodes.length === 0) {
				throw new Error(
					`Stage "${options.stageId}" not found in pipeline "${effectivePipeline.id}". Available stages: ${effectivePipeline.graph.nodes.map((n) => n.id).join(", ")}`,
				);
			}
			evictedContainerIds.add(options.stageId);
			explicitStageEvicted = expandTransitiveDownstreamStages(
				effectivePipeline.graph,
				groupNodes.map((n) => n.id),
			);
		}
	}

	const allItemRows = (
		await runtime.client.execute({
			sql: `SELECT run_id, probe_hash, item_key, item_label, status
			      FROM runs
			      WHERE pipeline_run_id = ? AND probe_id = ?
			      ORDER BY started_at, item_key`,
			args: [options.pipelineRunId, effectivePipeline.id],
		})
	).rows;

	const itemKeyFilter =
		options.itemKeys && options.itemKeys.length > 0
			? new Set(options.itemKeys)
			: undefined;

	const matching = allItemRows.filter((row) => {
		const st = String(row.status);
		if (st === "suspended" || st === "running" || st === "evaluating") {
			return false;
		}
		const itemKey = String(row.item_key ?? "");
		if (itemKeyFilter && !itemKeyFilter.has(itemKey)) return false;
		if (st === "error" || st === "aborted") return true;
		if (st === "done" && itemKeyFilter && options.stageId !== undefined) {
			return true;
		}
		return false;
	});

	if (matching.length === 0) {
		const rollup = await computeAndPersistCampaignRollup(
			runtime,
			options.pipelineRunId,
		);
		return {
			pipelineRunId: options.pipelineRunId,
			pipelineId: effectivePipeline.id,
			matchedCount: 0,
			status: rollup.status,
			counts: rollup.counts,
			costUsd: rollup.costUsd,
			retriedItems: [],
		};
	}

	const mismatchedItem = matching.find(
		(row) =>
			typeof row.probe_hash === "string" && row.probe_hash !== livePipelineHash,
	);
	if (mismatchedItem && !options.forceDanger) {
		throw new Error(
			`probe_hash mismatch for item "${String(mismatchedItem.item_key ?? mismatchedItem.run_id)}" (${String(mismatchedItem.run_id)}): source ${String(mismatchedItem.probe_hash)}, current ${livePipelineHash} (pass --force-danger only when upstream checkpoint schemas remain compatible)`,
		);
	}

	if (hashMismatch && options.forceDanger) {
		await runtime.client.execute({
			sql: "UPDATE pipeline_runs SET pipeline_hash = ? WHERE pipeline_run_id = ?",
			args: [livePipelineHash, options.pipelineRunId],
		});
	}
	await runtime.journal.updatePipelineRunStatus(
		options.pipelineRunId,
		"running",
	);

	const projectConfig =
		runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
	const maxInFlight = resolveWorkflowMaxInFlight(projectConfig);
	const evaluateEmbedder =
		runtime.embedder ??
		(() => {
			const rawEmbedder = projectEmbedderOf(projectConfig);
			return rawEmbedder
				? createCachedEmbedder(runtime.client, rawEmbedder)
				: undefined;
		})();

	let isBatchCampaign = false;
	const batchTableCheck = await runtime.client.execute(
		"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'batch_jobs'",
	);
	if (Number(batchTableCheck.rows[0]?.n ?? 0) > 0) {
		const bjRes = await runtime.client.execute({
			sql: "SELECT COUNT(*) AS n FROM batch_jobs WHERE pipeline_run_id = ?",
			args: [options.pipelineRunId],
		});
		isBatchCampaign = Number(bjRes.rows[0]?.n ?? 0) > 0;
	}
	const batchConfig = projectConfig?.batch;
	const useBatchWaveOnRetry =
		isBatchCampaign &&
		Boolean(batchConfig) &&
		Object.keys(batchConfig?.transports ?? {}).length > 0;

	let retryWaveCoordinator: CampaignWaveCoordinator | undefined;
	if (useBatchWaveOnRetry && batchConfig) {
		retryWaveCoordinator = new CampaignWaveCoordinator({
			runtime,
			pipelineRunId: options.pipelineRunId,
			pipelineId: effectivePipeline.id,
			batchConfig,
			detach: true,
			pollIntervalMs: Math.max(10, batchConfig.pollIntervalMs ?? 15_000),
		});
		const matchIds = matching.map((r) => String(r.run_id));
		const ph = matchIds.map(() => "?").join(", ");
		const existingStages = (
			await runtime.client.execute({
				sql: `SELECT run_id, stage_id, status FROM pipeline_stage_results
				      WHERE pipeline_run_id = ? AND run_id IN (${ph})`,
				args: [options.pipelineRunId, ...matchIds],
			})
		).rows;
		const byRun = new Map<string, Array<{ stageId: string; status: string }>>();
		for (const sr of existingStages) {
			const rid = String(sr.run_id);
			const list = byRun.get(rid) ?? [];
			list.push({
				stageId: String(sr.stage_id),
				status: String(sr.status),
			});
			byRun.set(rid, list);
		}
		for (const row of matching) {
			const rid = String(row.run_id);
			const rowsForItem = byRun.get(rid) ?? [];
			const failedSeeds = rowsForItem
				.filter(
					(s) =>
						s.status === "error" ||
						s.status === "blocked" ||
						s.status === "running",
				)
				.map((s) => s.stageId);
			const evicted = expandTransitiveDownstreamStages(
				effectivePipeline.graph,
				[...explicitStageEvicted, ...failedSeeds],
			);
			const preserved = rowsForItem
				.filter(
					(s) =>
						(s.status === "done" || s.status === "skipped") &&
						!evicted.has(s.stageId),
				)
				.map((s) => s.stageId);
			retryWaveCoordinator.registerActiveItem(rid, preserved);
		}
	}

	const topLevelSteps = collectTopLevelStepStageMap(effectivePipeline.stages);
	const retriedItems: Array<PipelineCampaignItemSummary | undefined> =
		new Array(matching.length);
	let stopLaunching = false;
	const effectiveMaxInFlight = retryWaveCoordinator
		? Math.max(maxInFlight, matching.length)
		: maxInFlight;

	let rollup: Awaited<ReturnType<typeof computeAndPersistCampaignRollup>>;
	try {
		await runAdaptiveItemWindow({
			items: matching,
			maxInFlight: effectiveMaxInFlight,
			shouldStopLaunching: () => stopLaunching,
			executeItem: async (row, idx) => {
				const runId = String(row.run_id);
				const itemKey = String(row.item_key ?? runId);
				const itemLabel = String(row.item_label ?? itemKey);

				const stageRows = (
					await runtime.client.execute({
						sql: `SELECT stage_id, status
						      FROM pipeline_stage_results
						      WHERE pipeline_run_id = ? AND run_id = ?`,
						args: [options.pipelineRunId, runId],
					})
				).rows;

				const itemFailedSeeds: string[] = [];
				for (const sr of stageRows) {
					const st = String(sr.status);
					if (st === "error" || st === "blocked" || st === "running") {
						itemFailedSeeds.push(String(sr.stage_id));
					}
				}
				const evictedStages = expandTransitiveDownstreamStages(
					effectivePipeline.graph,
					[...explicitStageEvicted, ...itemFailedSeeds],
				);

				const hydratedCompleted: Record<string, DurableCompletedStageMeta> = {};
				for (const sr of stageRows) {
					const stageId = String(sr.stage_id);
					const st = String(sr.status);
					if (evictedStages.has(stageId)) continue;
					if (st === "skipped") {
						hydratedCompleted[stageId] = { skipped: true };
					} else if (st === "done") {
						hydratedCompleted[stageId] = { skipped: false };
					}
				}

				const keysToDeleteFromCompleted = new Set<string>();
				const itemEvictedContainers = new Set<string>(evictedContainerIds);
				for (const sid of evictedStages) {
					keysToDeleteFromCompleted.add(sid);
					if (sid.includes("/")) {
						keysToDeleteFromCompleted.add(sid.slice(sid.lastIndexOf("/") + 1));
					}
					const node = nodeById.get(sid);
					if (node?.branchGroup) {
						itemEvictedContainers.add(node.branchGroup);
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
							itemEvictedContainers.add(acc);
							keysToDeleteFromCompleted.add(acc);
							keysToDeleteFromCompleted.add(part);
						}
					}
				}

				if (evictedStages.size > 0) {
					const evictedList = [...evictedStages];
					const placeholders = evictedList.map(() => "?").join(", ");
					await runtime.client.execute({
						sql: `DELETE FROM pipeline_stage_results
						      WHERE pipeline_run_id = ? AND run_id = ? AND stage_id IN (${placeholders})`,
						args: [options.pipelineRunId, runId, ...evictedList],
					});
					for (const sid of evictedList) {
						await runtime.client.execute({
							sql: "DELETE FROM artifacts WHERE run_id = ? AND name LIKE ?",
							args: [runId, `${sid}::%`],
						});
					}
				}

				const itemProbe = compilePipelineItemProbe(effectivePipeline, {
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId: options.pipelineRunId,
					datasetRef: String(campaignRow.dataset_ref ?? ""),
					kind: String(campaignRow.kind ?? "smoke") as RunKind,
					itemKey,
					itemLabel,
					itemToken: runId,
					...(retryWaveCoordinator
						? { waveCoordinator: retryWaveCoordinator }
						: {}),
					modelOverride: options.modelOverride,
					policyOverride: options.policyOverride,
					evaluateEmbedder,
				});

				let summary: RunSummary;
				try {
					summary = await runtime.retryProbeInPlace(itemProbe, {
						runId,
						forceDanger: options.forceDanger,
						skipLifecycleHooks: true,
						modelOverride: options.modelOverride,
						policyOverride: options.policyOverride,
						mutateSourceState: (sourceState) => {
							const rawCheckpoint = isPlainRecord(
								sourceState.metadata?.__voltagent_restart_checkpoint,
							)
								? sourceState.metadata.__voltagent_restart_checkpoint
								: undefined;
							const cpWfState = isPlainRecord(rawCheckpoint?.workflowState)
								? rawCheckpoint.workflowState
								: undefined;
							const topWfState = isPlainRecord(sourceState.workflowState)
								? sourceState.workflowState
								: undefined;

							const existingCompleted = stripLegacyCompletedOutputs({
								...(isPlainRecord(topWfState?.completedStages)
									? topWfState.completedStages
									: {}),
								...(isPlainRecord(cpWfState?.completedStages)
									? cpWfState.completedStages
									: {}),
							});
							const mergedCompleted: Record<string, unknown> = {
								...existingCompleted,
								...hydratedCompleted,
							};
							for (const k of keysToDeleteFromCompleted) {
								delete mergedCompleted[k];
							}

							const cleanMap = (
								raw: unknown,
							): Record<string, unknown> | undefined => {
								if (!isPlainRecord(raw)) return undefined;
								const copy = { ...raw };
								for (const sid of evictedStages) {
									delete copy[sid];
								}
								return copy;
							};

							const baseWfState: Record<string, unknown> = {
								...(topWfState ?? {}),
								...(cpWfState ?? {}),
							};
							const nextPending = cleanMap(baseWfState.pendingCheckFailures);
							const nextSuspended = cleanMap(
								baseWfState.suspendedChildExecutions,
							);
							const nextAutoResumed = cleanMap(baseWfState.autoResumedStages);

							const nextWfState: Record<string, unknown> = {
								...baseWfState,
								completedStages: mergedCompleted,
								...(nextPending ? { pendingCheckFailures: nextPending } : {}),
								...(nextSuspended
									? { suspendedChildExecutions: nextSuspended }
									: {}),
								...(nextAutoResumed
									? { autoResumedStages: nextAutoResumed }
									: {}),
							};

							return {
								...sourceState,
								...(sourceState.status === "running"
									? { status: "cancelled" as const }
									: {}),
								workflowState: nextWfState,
								...(rawCheckpoint && isPlainRecord(sourceState.metadata)
									? {
											metadata: {
												...sourceState.metadata,
												__voltagent_restart_checkpoint: {
													...rawCheckpoint,
													workflowState: nextWfState,
												},
											},
										}
									: {}),
							};
						},
						stepId: (effectiveState, workflowSteps) => {
							const wfStateRec = isPlainRecord(effectiveState.workflowState)
								? effectiveState.workflowState
								: {};
							const completedRec = isPlainRecord(wfStateRec.completedStages)
								? wfStateRec.completedStages
								: {};
							const stepStagesById = new Map(
								topLevelSteps.map((entry) => [entry.stepId, entry]),
							);
							for (
								let stepIdx = 0;
								stepIdx < workflowSteps.length;
								stepIdx += 1
							) {
								const wfStep = workflowSteps[stepIdx];
								if (!wfStep) continue;
								if (
									!hasHistoricalVoltAgentSnapshot(
										effectiveState,
										wfStep.id,
										stepIdx,
									)
								) {
									return wfStep.id;
								}
								const mapped = stepStagesById.get(wfStep.id);
								if (
									mapped?.containerId &&
									options.stageId !== undefined &&
									evictedContainerIds.has(mapped.containerId) &&
									wfStep.id.endsWith("::__entry")
								) {
									return wfStep.id;
								}
								if (
									mapped?.stageIds.some(
										(sid) => evictedStages.has(sid) || !(sid in completedRec),
									)
								) {
									return wfStep.id;
								}
							}
							const lastStep = workflowSteps[workflowSteps.length - 1];
							if (!lastStep) {
								throw new Error(
									`Pipeline "${effectivePipeline.id}" compiled 0 workflow steps`,
								);
							}
							return lastStep.id;
						},
					});
				} finally {
					retryWaveCoordinator?.removeActiveItem(runId);
				}

				if (summary.status !== "suspended") {
					runtime.releaseExecution?.(summary.runId);
				}
				retriedItems[idx] = {
					itemKey,
					itemLabel,
					runId: summary.runId,
					status: summary.status,
					...(summary.error ? { error: summary.error } : {}),
					...(summary.suspension ? { suspension: summary.suspension } : {}),
				};
				if (summary.status === "error" && campaignMode === "fail_fast") {
					stopLaunching = true;
				}
				if (
					summary.status === "suspended" &&
					summary.suspension?.reasonCode !== "waiting_batch" &&
					haltOnSuspend
				) {
					stopLaunching = true;
				}
				return {
					status: summary.status,
					error: summary.error,
					rateLimitedRetries: summary.rateLimitedRetries,
				};
			},
		});
	} finally {
		rollup = await computeAndPersistCampaignRollup(
			runtime,
			options.pipelineRunId,
		);
	}

	return {
		pipelineRunId: options.pipelineRunId,
		pipelineId: effectivePipeline.id,
		matchedCount: matching.length,
		status: rollup.status,
		counts: rollup.counts,
		costUsd: rollup.costUsd,
		retriedItems: retriedItems.filter(
			(item): item is PipelineCampaignItemSummary => item !== undefined,
		),
	};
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

/** `$0` deterministic schema-driven mock selftest across the entire connected pipeline DAG. */
export async function selfTestPipeline(
	pipeline: PipelineDefinition,
	options: {
		datasetRef: string;
		limit?: number;
		autoAction?: string;
		batch?: boolean;
	},
): Promise<PipelineSelfTestReport> {
	const validation = validatePipelineDefinition(pipeline);
	if (!validation.valid) {
		return {
			pipelineId: pipeline.id,
			passed: false,
			pipelineRunId: "",
			status: "error",
			stageCount: validation.stageCount,
			items: [],
			issues: validation.diagnostics
				.filter((d) => d.severity === "error")
				.map((d) => d.message),
		};
	}

	const dir = mkdtempSync(path.join(tmpdir(), "aqven-pipeline-test-"));
	try {
		const dbUrl = `file:${path.join(dir, "platform.db")}`;
		const useBatch =
			options.batch === true || Boolean(pipeline.execution?.batch);
		const mockBatchTransport = useBatch
			? createMockBatchTransport()
			: undefined;
		const runtime = await createProbeRuntime({
			dbUrl,
			blobsDir: path.join(dir, "blobs"),
			stability: { embedder: createMockEmbedder() },
			modelFactory: (modelId) => createMockModel({ modelId }) as never,
			...(mockBatchTransport
				? {
						config: {
							batch: {
								transports: { [mockBatchTransport.id]: mockBatchTransport },
								defaultTransport: mockBatchTransport.id,
								pollIntervalMs: 10,
							},
						},
					}
				: {}),
		});
		try {
			const summary = await runPipeline(
				runtime,
				options.autoAction
					? {
							...pipeline,
							execution: {
								...pipeline.execution,
								mode: "auto",
								autoResumeData: { action: options.autoAction },
							},
						}
					: pipeline,
				{
					datasetRef: options.datasetRef,
					kind: "smoke",
					limit: options.limit ?? 1,
					...(options.batch ? { batch: true } : {}),
					...(mockBatchTransport
						? { batchTransportOverride: mockBatchTransport }
						: {}),
				},
			);
			const issues: string[] = [];
			for (const item of summary.items) {
				if (item.status === "error") {
					issues.push(
						`Item "${item.itemKey}" failed: ${item.error ?? "unknown error"}`,
					);
				}
			}
			return {
				pipelineId: pipeline.id,
				passed:
					issues.length === 0 &&
					(summary.status === "done" ||
						summary.status === "suspended" ||
						summary.status === "waiting_batch"),
				pipelineRunId: summary.pipelineRunId,
				status: summary.status,
				stageCount: validation.stageCount,
				items: summary.items,
				issues,
			};
		} finally {
			await runtime.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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

function isPipelineDefinition(value: unknown): value is PipelineDefinition {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<PipelineDefinition>;
	return (
		typeof candidate.id === "string" &&
		(typeof candidate.version === "string" ||
			typeof candidate.version === "number") &&
		Array.isArray(candidate.stages) &&
		!!candidate.graph &&
		typeof candidate.graph === "object"
	);
}

async function hashPipelineFolderSources(dir: string): Promise<string> {
	const files: string[] = [];
	const walk = async (current: string) => {
		for (const entry of (await readdir(current, { withFileTypes: true })).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (!isProbeIgnoredSourceDir(entry.name)) {
					await walk(full);
				}
			} else if (isProbeRuntimeSourceFile(entry.name)) {
				files.push(full);
			}
		}
	};
	await walk(dir);
	const parts: string[] = [];
	for (const file of files) {
		parts.push(path.relative(dir, file), await readFile(file, "utf8"));
	}
	return contentHash(parts);
}

/** Resolve default `pipelines/` directory next to `probes/` (or `PIPELINE_DIR`). */
export function resolvePipelinesDir(
	probesDir?: string,
	explicitPipelinesDir?: string,
): string {
	if (explicitPipelinesDir) return path.resolve(explicitPipelinesDir);
	if (process.env.PIPELINE_DIR) return path.resolve(process.env.PIPELINE_DIR);
	if (probesDir) return path.resolve(probesDir, "..", "pipelines");
	if (process.env.PROBE_DIR) {
		return path.resolve(process.env.PROBE_DIR, "..", "pipelines");
	}
	return path.resolve("src/pipelines");
}

/**
 * Auto-discovers pipelines: every `<pipelinesDir>/<name>/pipeline.ts` that
 * exports `pipeline: PipelineDefinition` is registered automatically.
 */
export async function discoverPipelines(
	pipelinesDir = resolvePipelinesDir(),
	probesDir?: string,
): Promise<DiscoveredPipelines> {
	const pipelines = new Map<string, LoadedPipeline>();
	const errors: PipelineLoadError[] = [];
	let entries: string[] = [];
	try {
		entries = await readdir(pipelinesDir);
	} catch {
		return { pipelines, errors };
	}

	const resolvedProbesDir =
		probesDir ??
		(process.env.PROBE_DIR
			? path.resolve(process.env.PROBE_DIR)
			: path.resolve(pipelinesDir, "..", "probes"));

	for (const entry of entries.sort()) {
		const pipelineDir = path.join(pipelinesDir, entry);
		const pipelineFile = path.join(pipelineDir, "pipeline.ts");
		try {
			const mod = (await import(pathToFileURL(pipelineFile).href)) as {
				pipeline?: unknown;
			};
			if (isPipelineDefinition(mod.pipeline)) {
				const folderHash = await hashPipelineFolderSources(pipelineDir);
				const childProbeHashes: Array<{ id: string; hash: string }> = [];
				for (const childProbe of collectPipelineProbes(mod.pipeline)) {
					if (childProbe.sourceHash) {
						childProbeHashes.push({
							id: childProbe.id,
							hash: childProbe.sourceHash,
						});
						continue;
					}
					// Best-effort hash of child probe folder if imported directly
					const guessDir = path.join(
						resolvedProbesDir,
						childProbe.id.replace(/\./g, "-"),
					);
					try {
						const h = await computeProbeSourceHash(guessDir, childProbe);
						childProbeHashes.push({ id: childProbe.id, hash: h });
					} catch {
						childProbeHashes.push({
							id: childProbe.id,
							hash: contentHash({
								id: childProbe.id,
								version: String(childProbe.version),
							}),
						});
					}
				}
				const combinedHash = contentHash({
					folderHash,
					stages: mod.pipeline.graph.nodes.map((n) => ({
						id: n.id,
						kind: n.kind,
						probeId: n.probeId,
						dependsOn: n.dependsOn,
						onCheckFail: n.onCheckFail,
					})),
					childProbeHashes,
				});
				pipelines.set(mod.pipeline.id, {
					definition: {
						...mod.pipeline,
						sourceHash: combinedHash,
					},
					dir: entry,
				});
			} else if (mod.pipeline !== undefined) {
				errors.push({
					dir: entry,
					error:
						"pipeline export exists but is not a PipelineDefinition (use definePipeline)",
				});
			}
		} catch (err) {
			errors.push({
				dir: entry,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	return { pipelines, errors };
}

export type PipelineLookupInput =
	| ReadonlyMap<string, PipelineDefinition | LoadedPipeline>
	| Readonly<Record<string, PipelineDefinition | LoadedPipeline>>
	| ReadonlyArray<PipelineDefinition | LoadedPipeline>;

function resolvePipelineFromLookup(
	source: PipelineLookupInput,
	pipelineId: string,
): PipelineDefinition | undefined {
	let raw: PipelineDefinition | LoadedPipeline | undefined;
	if (
		source instanceof Map ||
		typeof (source as ReadonlyMap<string, unknown>).get === "function"
	) {
		raw = (
			source as ReadonlyMap<string, PipelineDefinition | LoadedPipeline>
		).get(pipelineId);
	} else if (Array.isArray(source)) {
		raw = source.find((entry) =>
			isPipelineDefinition(entry)
				? entry.id === pipelineId
				: entry.definition.id === pipelineId,
		);
	} else if (isPlainRecord(source)) {
		raw = (
			source as Readonly<Record<string, PipelineDefinition | LoadedPipeline>>
		)[pipelineId];
	}
	if (!raw) return undefined;
	return isPipelineDefinition(raw) ? raw : raw.definition;
}

export interface SyncPipelineBatchesOptions {
	pipelineRunId?: string;
	batchJobId?: string;
	resumeWaitingPipelines?: boolean;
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

const activeBatchSyncCampaignIds = new Set<string>();

/**
 * Poll open `batch_jobs` in SQLite, download completed results into `batch_job_items`
 * (executing poison-pill quarantine + `N - 1` clean resubmit automatically when needed),
 * and when all open batches for a `waiting_batch` `pipeline_run` have settled,
 * resume waiting items from their durable checkpoints — advancing them either to the
 * next batch wave (`waiting_batch`) or all the way to `done`.
 */
export async function syncPipelineBatches(
	runtime: ProbeRuntime,
	pipelinesById: PipelineLookupInput,
	options: SyncPipelineBatchesOptions = {},
): Promise<BatchSyncResult> {
	const probesDir = options.probesDir;
	const projectConfig =
		runtime.config ?? (await loadAqvenConfig(probesDir)) ?? undefined;
	const baseBatchConfig = projectConfig?.batch ?? {};
	const effectiveBatchConfig: AqvenBatchConfig = options.batchTransportOverride
		? {
				...baseBatchConfig,
				transports: {
					...(baseBatchConfig.transports ?? {}),
					[options.batchTransportOverride.id]: options.batchTransportOverride,
				},
				defaultTransport:
					baseBatchConfig.defaultTransport ?? options.batchTransportOverride.id,
			}
		: baseBatchConfig;

	const pollSummary = await pollAndHydrateBatchJobs({
		client: runtime.client,
		batchConfig: effectiveBatchConfig,
		transportOverride: options.batchTransportOverride,
		pipelineRunId: options.pipelineRunId,
		batchJobId: options.batchJobId,
		signal: options.signal,
	});

	const resumedPipelines: BatchSyncPipelineOutcome[] = [];
	if (options.resumeWaitingPipelines === false) {
		return { ...pollSummary, resumedPipelines };
	}

	const campaignClauses = [
		`(
			status = 'waiting_batch'
			OR (
				status IN ('running', 'aborted', 'error')
				AND (
					EXISTS (
						SELECT 1 FROM pipeline_stage_results psr
						WHERE psr.pipeline_run_id = pipeline_runs.pipeline_run_id
						  AND psr.status = 'waiting_batch'
					)
					OR EXISTS (
						SELECT 1 FROM runs rw
						WHERE rw.pipeline_run_id = pipeline_runs.pipeline_run_id
						  AND rw.status = 'suspended'
						  AND json_extract(rw.suspend_json, '$.reasonCode') = 'waiting_batch'
					)
					OR EXISTS (
						SELECT 1 FROM batch_job_items bji
						JOIN runs r2 ON r2.run_id = bji.run_id
						WHERE bji.pipeline_run_id = pipeline_runs.pipeline_run_id
						  AND bji.status = 'completed'
						  AND r2.status IN ('running', 'aborted')
						  AND NOT EXISTS (
							SELECT 1 FROM pipeline_stage_results psr3
							WHERE psr3.run_id = bji.run_id
							  AND psr3.stage_id = bji.stage_id
							  AND psr3.status IN ('done', 'skipped')
						  )
					)
					OR (
						EXISTS (
							SELECT 1 FROM batch_jobs bj2
							WHERE bj2.pipeline_run_id = pipeline_runs.pipeline_run_id
						)
						AND (
							EXISTS (
								SELECT 1 FROM runs r3
								WHERE r3.pipeline_run_id = pipeline_runs.pipeline_run_id
								  AND r3.probe_id = pipeline_runs.pipeline_id
								  AND r3.status IN ('running', 'evaluating')
							)
							OR EXISTS (
								SELECT 1 FROM pipeline_stage_results psr4
								WHERE psr4.pipeline_run_id = pipeline_runs.pipeline_run_id
								  AND psr4.status = 'running'
							)
						)
					)
				)
			)
		)`,
	];
	const campaignArgs: string[] = [];
	if (options.pipelineRunId) {
		campaignClauses.push("(pipeline_run_id = ? OR pipeline_run_id LIKE ?)");
		campaignArgs.push(options.pipelineRunId, `${options.pipelineRunId}%`);
	}
	const waitingCampaigns = (
		await runtime.client.execute({
			sql: `SELECT pipeline_run_id, pipeline_id, dataset_ref, kind, mode, on_check_fail
			      FROM pipeline_runs
			      WHERE ${campaignClauses.join(" AND ")}
			      ORDER BY started_at`,
			args: campaignArgs,
		})
	).rows;

	const evaluateEmbedder =
		runtime.embedder ??
		(() => {
			const rawEmbedder = projectEmbedderOf(projectConfig);
			return rawEmbedder
				? createCachedEmbedder(runtime.client, rawEmbedder)
				: undefined;
		})();

	for (const campaignRow of waitingCampaigns) {
		const pipelineRunId = String(campaignRow.pipeline_run_id);
		const pipelineId = String(campaignRow.pipeline_id);
		if (activeBatchSyncCampaignIds.has(pipelineRunId)) {
			continue;
		}

		const openJobsRes = await runtime.client.execute({
			sql: `SELECT COUNT(*) AS n FROM batch_jobs
			      WHERE pipeline_run_id = ?
			        AND status IN ('collecting', 'submitting', 'validating', 'in_progress', 'finalizing')`,
			args: [pipelineRunId],
		});
		if (Number(openJobsRes.rows[0]?.n ?? 0) > 0) {
			continue;
		}
		if (
			effectiveBatchConfig.onBatchFail !== "fallback_sync" &&
			(await hasUnrecoveredFailedBatchItems(runtime.client, {
				pipelineRunId,
			}))
		) {
			continue;
		}

		const leases = await inspectPipelineRunningLeases(
			runtime.client,
			pipelineRunId,
			pipelineId,
		);
		if (leases.liveRunIds.length > 0) {
			continue;
		}

		const basePipeline = resolvePipelineFromLookup(pipelinesById, pipelineId);
		if (!basePipeline) {
			if (options.pipelineRunId) {
				throw new Error(
					`Pipeline definition "${pipelineId}" not found while syncing pipeline_run ${pipelineRunId}`,
				);
			}
			continue;
		}

		const autoRecoveredOrphanIds =
			leases.orphanedRunIds.length > 0
				? await finalizeOrphanedPipelineItemRuns(
						runtime.client,
						pipelineRunId,
						leases.orphanedRunIds,
						"owner process exited during batch campaign execution",
					)
				: [];

		const effectivePipeline: PipelineDefinition = {
			...basePipeline,
			execution: {
				...basePipeline.execution,
				mode: String(
					campaignRow.mode ?? basePipeline.execution?.mode ?? "settle",
				) as PipelineExecutionMode,
				onCheckFail: String(
					campaignRow.on_check_fail ??
						basePipeline.execution?.onCheckFail ??
						"block",
				) as StageCheckPolicy,
			},
		};

		const orphanPlaceholders =
			autoRecoveredOrphanIds.length > 0
				? `OR r.run_id IN (${autoRecoveredOrphanIds.map(() => "?").join(", ")})`
				: "";

		const waitingItemRows = (
			await runtime.client.execute({
				sql: `SELECT r.run_id, r.item_key, r.item_label, r.status, r.suspend_json, r.workflow_execution_id
				      FROM runs r
				      WHERE r.pipeline_run_id = ? AND r.probe_id = ?
				        AND (
				          (r.status = 'suspended' AND json_extract(r.suspend_json, '$.reasonCode') = 'waiting_batch')
				          OR EXISTS (
				            SELECT 1 FROM pipeline_stage_results psr
				            WHERE psr.pipeline_run_id = r.pipeline_run_id
				              AND psr.run_id = r.run_id
				              AND psr.status = 'waiting_batch'
				          )
				          OR (
				            r.status = 'aborted'
				            AND EXISTS (
				              SELECT 1 FROM batch_job_items bji
				              WHERE bji.pipeline_run_id = r.pipeline_run_id
				                AND bji.run_id = r.run_id
				                AND bji.status = 'completed'
				                AND NOT EXISTS (
				                  SELECT 1 FROM pipeline_stage_results psr2
				                  WHERE psr2.run_id = r.run_id
				                    AND psr2.stage_id = bji.stage_id
				                    AND psr2.status IN ('done', 'skipped')
				                )
				            )
				          )
				          ${orphanPlaceholders}
				        )
				      ORDER BY r.started_at, r.item_key`,
				args: [pipelineRunId, pipelineId, ...autoRecoveredOrphanIds],
			})
		).rows;

		if (waitingItemRows.length === 0) {
			const rollup = await computeAndPersistCampaignRollup(
				runtime,
				pipelineRunId,
			);
			resumedPipelines.push({
				pipelineRunId,
				pipelineId,
				status: rollup.status,
				resumedItemsCount: 0,
				counts: rollup.counts,
				costUsd: rollup.costUsd,
			});
			continue;
		}

		activeBatchSyncCampaignIds.add(pipelineRunId);
		let rollup: Awaited<ReturnType<typeof computeAndPersistCampaignRollup>>;
		try {
			await runtime.journal.updatePipelineRunStatus(pipelineRunId, "running");

			const completedStagesRows = (
				await runtime.client.execute({
					sql: `SELECT run_id, stage_id, status FROM pipeline_stage_results
					      WHERE pipeline_run_id = ? AND status IN ('done', 'skipped')`,
					args: [pipelineRunId],
				})
			).rows;
			const completedByRunId = new Map<string, Set<string>>();
			const completedStatusByRunId = new Map<
				string,
				Array<{ stageId: string; status: string }>
			>();
			for (const csr of completedStagesRows) {
				const rid = String(csr.run_id);
				const sid = String(csr.stage_id);
				const st = String(csr.status);
				let set = completedByRunId.get(rid);
				if (!set) {
					set = new Set<string>();
					completedByRunId.set(rid, set);
				}
				set.add(sid);
				let list = completedStatusByRunId.get(rid);
				if (!list) {
					list = [];
					completedStatusByRunId.set(rid, list);
				}
				list.push({ stageId: sid, status: st });
			}

			const itemMetaByRunId = new Map<
				string,
				{ itemKey: string; itemLabel?: string }
			>();
			for (const row of waitingItemRows) {
				const rid = String(row.run_id);
				const ik = String(row.item_key ?? rid);
				itemMetaByRunId.set(rid, {
					itemKey: ik,
					itemLabel: String(row.item_label ?? ik),
				});
			}

			const topLevelSteps = collectTopLevelStepStageMap(
				effectivePipeline.stages,
			);
			const nodeById = new Map(
				effectivePipeline.graph.nodes.map((node) => [node.id, node]),
			);
			const sliceSize = Math.max(
				1,
				effectiveBatchConfig.waveMaxItems ??
					Math.max(resolveWorkflowMaxInFlight(projectConfig), 256),
			);
			const pollIntervalMs = Math.max(
				10,
				effectiveBatchConfig.pollIntervalMs ?? 15_000,
			);

			for (
				let offset = 0;
				offset < waitingItemRows.length;
				offset += sliceSize
			) {
				const slice = waitingItemRows.slice(offset, offset + sliceSize);
				const waveCoordinator = new CampaignWaveCoordinator({
					runtime,
					pipelineRunId,
					pipelineId,
					batchConfig: effectiveBatchConfig,
					transportOverride: options.batchTransportOverride,
					detach: true,
					pollIntervalMs,
				});
				for (const row of slice) {
					const rid = String(row.run_id);
					waveCoordinator.registerActiveItem(rid, completedByRunId.get(rid));
				}

				const firstRow = slice[0];
				const firstRunId = String(firstRow?.run_id ?? "");
				const firstKey = String(firstRow?.item_key ?? firstRunId);
				const sharedItemProbe = compilePipelineItemProbe(effectivePipeline, {
					runtime,
					pipeline: effectivePipeline,
					pipelineRunId,
					datasetRef: String(campaignRow.dataset_ref ?? ""),
					kind: String(campaignRow.kind ?? "smoke") as RunKind,
					itemKey: firstKey,
					itemLabel: String(firstRow?.item_label ?? firstKey),
					itemMetaByRunId,
					waveCoordinator,
					evaluateEmbedder,
				});

				for (const row of slice) {
					const execId =
						row.workflow_execution_id != null &&
						String(row.workflow_execution_id).length > 0
							? String(row.workflow_execution_id)
							: String(row.run_id);
					await runtime.compactExecutionStateIfOversized?.(execId);
				}

				await Promise.all(
					slice.map(async (row) => {
						const runId = String(row.run_id);
						try {
							if (String(row.status) === "suspended") {
								const summary = await runtime.resumeHitlProbe(sharedItemProbe, {
									runId,
									resumeData: { __aqvenBatchResume: true },
									skipLifecycleHooks: true,
								});
								runtime.releaseExecution?.(summary.runId);
							} else {
								const stageRows = (
									await runtime.client.execute({
										sql: `SELECT stage_id, status
										      FROM pipeline_stage_results
										      WHERE pipeline_run_id = ? AND run_id = ?`,
										args: [pipelineRunId, runId],
									})
								).rows;
								const evictedSeeds: string[] = [];
								for (const sr of stageRows) {
									const st = String(sr.status);
									if (st !== "done" && st !== "skipped") {
										evictedSeeds.push(String(sr.stage_id));
									}
								}
								const evictedStages = expandTransitiveDownstreamStages(
									effectivePipeline.graph,
									evictedSeeds,
								);
								const hydratedCompleted: Record<
									string,
									DurableCompletedStageMeta
								> = {};
								for (const entry of completedStatusByRunId.get(runId) ?? []) {
									if (evictedStages.has(entry.stageId)) continue;
									if (entry.status === "skipped") {
										hydratedCompleted[entry.stageId] = {
											skipped: true,
										};
									} else if (entry.status === "done") {
										hydratedCompleted[entry.stageId] = {
											skipped: false,
										};
									}
								}

								const keysToDelete = new Set<string>();
								for (const sid of evictedStages) {
									keysToDelete.add(sid);
									if (sid.includes("/")) {
										keysToDelete.add(sid.slice(sid.lastIndexOf("/") + 1));
									}
									const node = nodeById.get(sid);
									if (node?.branchGroup) {
										keysToDelete.add(node.branchGroup);
										if (node.branchGroup.includes("/")) {
											keysToDelete.add(
												node.branchGroup.slice(
													node.branchGroup.lastIndexOf("/") + 1,
												),
											);
										}
									}
								}

								if (evictedStages.size > 0) {
									const evictedList = [...evictedStages];
									const placeholders = evictedList.map(() => "?").join(", ");
									await runtime.client.execute({
										sql: `DELETE FROM pipeline_stage_results
										      WHERE pipeline_run_id = ? AND run_id = ? AND stage_id IN (${placeholders}) AND status != 'waiting_batch'`,
										args: [pipelineRunId, runId, ...evictedList],
									});
									for (const sid of evictedList) {
										await runtime.client.execute({
											sql: "DELETE FROM artifacts WHERE run_id = ? AND name LIKE ?",
											args: [runId, `${sid}::%`],
										});
									}
								}

								if (String(row.status) === "running") {
									await runtime.client.execute({
										sql: "UPDATE runs SET status = 'aborted' WHERE run_id = ? AND status = 'running'",
										args: [runId],
									});
								}

								const summary = await runtime.retryProbeInPlace(
									sharedItemProbe,
									{
										runId,
										forceDanger: true,
										skipLifecycleHooks: true,
										mutateSourceState: (sourceState) => {
											const rawCheckpoint = isPlainRecord(
												sourceState.metadata?.__voltagent_restart_checkpoint,
											)
												? sourceState.metadata.__voltagent_restart_checkpoint
												: undefined;
											const cpWfState = isPlainRecord(
												rawCheckpoint?.workflowState,
											)
												? rawCheckpoint.workflowState
												: undefined;
											const topWfState = isPlainRecord(
												sourceState.workflowState,
											)
												? sourceState.workflowState
												: undefined;
											const mergedCompleted: Record<string, unknown> = {
												...stripLegacyCompletedOutputs({
													...(isPlainRecord(topWfState?.completedStages)
														? topWfState.completedStages
														: {}),
													...(isPlainRecord(cpWfState?.completedStages)
														? cpWfState.completedStages
														: {}),
												}),
												...hydratedCompleted,
											};
											for (const k of keysToDelete) {
												delete mergedCompleted[k];
											}
											const cleanStaleStageKeys = (
												raw: unknown,
											): Record<string, unknown> | undefined => {
												if (!isPlainRecord(raw)) return undefined;
												const copy = { ...raw };
												for (const sid of evictedStages) {
													delete copy[sid];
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
											const nextPending = cleanStaleStageKeys(
												baseWfState.pendingCheckFailures,
											);
											const nextSuspended = cleanStaleStageKeys(
												baseWfState.suspendedChildExecutions,
											);
											const nextAutoResumed = cleanStaleStageKeys(
												baseWfState.autoResumedStages,
											);
											const nextWfState: Record<string, unknown> = {
												...baseWfState,
												completedStages: mergedCompleted,
												...(nextPending
													? { pendingCheckFailures: nextPending }
													: {}),
												...(nextSuspended
													? { suspendedChildExecutions: nextSuspended }
													: {}),
												...(nextAutoResumed
													? { autoResumedStages: nextAutoResumed }
													: {}),
											};
											return {
												...sourceState,
												...(sourceState.status === "running"
													? { status: "cancelled" as const }
													: {}),
												workflowState: nextWfState,
												...(rawCheckpoint && isPlainRecord(sourceState.metadata)
													? {
															metadata: {
																...sourceState.metadata,
																__voltagent_restart_checkpoint: {
																	...rawCheckpoint,
																	workflowState: nextWfState,
																},
															},
														}
													: {}),
											};
										},
										stepId: (effectiveState, workflowSteps) => {
											const wfStateRec = isPlainRecord(
												effectiveState.workflowState,
											)
												? effectiveState.workflowState
												: {};
											const completedRec = isPlainRecord(
												wfStateRec.completedStages,
											)
												? wfStateRec.completedStages
												: {};
											const stepStagesById = new Map(
												topLevelSteps.map((entry) => [entry.stepId, entry]),
											);
											for (
												let stepIdx = 0;
												stepIdx < workflowSteps.length;
												stepIdx += 1
											) {
												const wfStep = workflowSteps[stepIdx];
												if (!wfStep) continue;
												if (
													!hasHistoricalVoltAgentSnapshot(
														effectiveState,
														wfStep.id,
														stepIdx,
													)
												) {
													return wfStep.id;
												}
												const mapped = stepStagesById.get(wfStep.id);
												if (
													mapped?.stageIds.some(
														(sid) =>
															evictedStages.has(sid) || !(sid in completedRec),
													)
												) {
													return wfStep.id;
												}
											}
											const lastStep = workflowSteps[workflowSteps.length - 1];
											if (!lastStep) {
												throw new Error(
													`Pipeline "${effectivePipeline.id}" compiled 0 workflow steps`,
												);
											}
											return lastStep.id;
										},
									},
								);
								runtime.releaseExecution?.(summary.runId);
							}
						} finally {
							runtime.releaseExecution?.(runId);
							waveCoordinator.removeActiveItem(runId);
						}
					}),
				);
			}
		} finally {
			activeBatchSyncCampaignIds.delete(pipelineRunId);
			rollup = await computeAndPersistCampaignRollup(runtime, pipelineRunId);
		}

		resumedPipelines.push({
			pipelineRunId,
			pipelineId,
			status: rollup.status,
			resumedItemsCount: waitingItemRows.length,
			counts: rollup.counts,
			costUsd: rollup.costUsd,
		});
	}

	return {
		...pollSummary,
		resumedPipelines,
	};
}
