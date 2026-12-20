import type {
	PipelineBarrierErrorPolicy,
	PipelineBarrierMode,
	StageCheckPolicy,
} from "@aqven/db";
import type { DatasetRef } from "@aqven/patterns";
import type { z } from "zod";
import { resolveProbeEvaluate } from "../builder";
import type { createBoundCheck } from "../checks";
import type { EvaluateComponents } from "../components";
import { probeContractSnapshot } from "../contract-snapshot";
import { RuntimeConfigError } from "../errors";
import type { createBoundMetric } from "../metrics";
import type { TopLevelStepStageMapping } from "../ports/checkpoint-port";
import type { ProbeDefinition, ProbeEvaluateContext } from "../runtime";
import type {
	InternalStageOp,
	PipelineChainBuilder,
	PipelineDefinition,
	PipelineExecutionConfig,
	PipelineGraph,
	PipelineGraphEdge,
	PipelineGraphNode,
	PipelineItem,
	PipelineStepContext,
} from "./types";

export class StageChainRecordingBuilder {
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

	andBarrier(config: {
		id: string;
		name?: string;
		mode?: PipelineBarrierMode;
		onErrors?: PipelineBarrierErrorPolicy;
	}): this {
		this.ops.push({
			op: "barrier",
			id: config.id,
			name: config.name,
			mode: config.mode ?? "auto",
			onErrors: config.onErrors ?? "continue",
		});
		return this;
	}

	andBreakpoint(config: {
		id: string;
		name?: string;
		onErrors?: PipelineBarrierErrorPolicy;
	}): this {
		return this.andBarrier({
			...config,
			mode: "pause",
		});
	}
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
				continue;
			}

			if (item.op === "barrier") {
				const stageId = `${prefix}${item.id}`;
				nodes.push({
					id: stageId,
					kind: "barrier",
					label: item.name ?? item.id,
					barrierMode: item.mode,
					onErrors: item.onErrors,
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
		throw new RuntimeConfigError(
			"definePipeline requires a non-empty string `id`",
		);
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

export function collectLeafStageIds(
	ops: readonly InternalStageOp[],
	prefix = "",
): string[] {
	const out: string[] = [];
	for (const op of ops) {
		const sid = prefix ? `${prefix}/${op.id}` : op.id;
		if (op.op === "probe" || op.op === "step" || op.op === "barrier") {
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

export function collectTopLevelStepStageMap(
	ops: readonly InternalStageOp[],
	prefix = "",
): TopLevelStepStageMapping[] {
	const out: TopLevelStepStageMapping[] = [];
	for (const op of ops) {
		const sid = prefix ? `${prefix}/${op.id}` : op.id;
		if (op.op === "probe" || op.op === "step" || op.op === "barrier") {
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

export function expandTransitiveDownstreamStages(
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

/** Precompute transitive DAG ancestors for every stage node in `graph`. */
export function buildStageAncestorMap(
	graph: PipelineGraph,
): Map<string, Set<string>> {
	const incoming = new Map<string, string[]>();
	for (const node of graph.nodes) {
		incoming.set(node.id, []);
	}
	for (const edge of graph.edges) {
		const list = incoming.get(edge.to) ?? [];
		list.push(edge.from);
		incoming.set(edge.to, list);
	}
	const ancestorsByStage = new Map<string, Set<string>>();
	for (const node of graph.nodes) {
		const visited = new Set<string>();
		const queue = [...(incoming.get(node.id) ?? [])];
		while (queue.length > 0) {
			const prev = queue.shift() as string;
			if (visited.has(prev)) continue;
			visited.add(prev);
			for (const parent of incoming.get(prev) ?? []) {
				if (!visited.has(parent)) queue.push(parent);
			}
		}
		ancestorsByStage.set(node.id, visited);
	}
	return ancestorsByStage;
}
