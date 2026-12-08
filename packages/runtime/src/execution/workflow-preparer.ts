/**
 * Probe workflow materialization, UI contract summarization, `probe_hash`
 * computation, and `definitions` table registration with WeakMap caching.
 */
import { type ResolvedPolicy, contentHash, withScope } from "@aqven/core";
import type { Journal } from "@aqven/journal";
import {
	type PlatformAgentConfig,
	type WorkflowResources,
	type WorkflowStabilityConfig,
	createWorkflowChain,
	defineInference,
} from "@aqven/patterns";
import type { Client } from "@libsql/client";
import type { Agent, VoltAgent } from "@voltagent/core";
import { z } from "zod";
import { type AqvenConfig, type Embedder, projectEmbedderOf } from "../config";
import { probeContractSnapshot } from "../contract-snapshot";
import { createDbEmbeddingCache } from "../embedding-cache";
import { serializeWorkflowGraph } from "../graph";
import {
	summarizeModelDisplayLabel,
	synthesizeDisplayProviderOptions,
} from "../llm";
import type {
	DurableChain,
	DurableWorkflow,
	InheritedAgentDefaults,
	ProbeBuildContext,
	ProbeDefinition,
	ProbeRuntimeOptions,
	RunnableChain,
} from "./types";

/**
 * Full probe structure for UI display: workflow (input/output), inferences, agents.
 * Best-effort: any summarization error falls back to empty fields without breaking the run.
 */
export function summarizeProbeDefinition(
	probe: ProbeDefinition,
): Record<string, unknown> {
	try {
		const workflow = probe.workflow as
			| {
					id?: string;
					name?: string;
					input?: z.ZodType;
					result?: z.ZodType;
					inferences?: Record<string, unknown>;
			  }
			| undefined;
		const specs = {
			...(workflow?.inferences ?? {}),
			...(probe.inferences ?? {}),
		} as Record<string, Record<string, unknown>>;
		const jsonSchema = (schema: unknown): unknown => {
			try {
				return schema ? z.toJSONSchema(schema as z.ZodType) : undefined;
			} catch {
				return undefined;
			}
		};
		const summarizeAgent = (agent: unknown): unknown => {
			if (!agent || typeof agent !== "object") return undefined;
			const config = agent as Record<string, unknown>;
			return {
				name: config.name,
				model: summarizeModelDisplayLabel(config.model),
				instructions:
					typeof config.instructions === "string"
						? config.instructions
						: undefined,
				maxRetries: config.maxRetries,
				providerOptions: synthesizeDisplayProviderOptions(
					config.model,
					config.providerOptions,
				),
				callDefaults: config.callDefaults,
			};
		};
		const summarizeValidators = (validators: unknown): unknown[] => {
			if (!Array.isArray(validators)) return [];
			return validators.map(
				(validator) =>
					(validator as { meta?: unknown }).meta ?? { kind: "custom" },
			);
		};
		const summarizePrompt = (prompt: unknown): unknown => {
			if (typeof prompt === "string") return { template: prompt };
			if (prompt && typeof prompt === "object") {
				const record = prompt as Record<string, unknown>;
				return {
					template:
						typeof record.template === "string"
							? record.template
							: typeof record.source === "string"
								? record.source
								: undefined,
					vars:
						record.vars && typeof record.vars === "object"
							? Object.keys(record.vars)
							: undefined,
				};
			}
			return undefined;
		};
		const summarizeOutput = (output: unknown): unknown => {
			if (typeof output === "function") return { factory: true };
			if (output && typeof output === "object" && "schema" in output) {
				const wrapper = output as { schema: unknown; universe?: unknown };
				return {
					completeness: true,
					universe: wrapper.universe,
					schema: jsonSchema(wrapper.schema),
				};
			}
			return jsonSchema(output);
		};
		return {
			workflow: workflow
				? {
						id: workflow.id,
						name: workflow.name,
						input: jsonSchema(workflow.input),
						result: jsonSchema(workflow.result),
					}
				: undefined,
			inferences: Object.entries(specs).map(([name, spec]) => ({
				name,
				agent: summarizeAgent(spec.agent),
				prompt: summarizePrompt(spec.prompt),
				allowedSets:
					spec.allowedSets && typeof spec.allowedSets === "object"
						? Object.keys(spec.allowedSets)
						: [],
				validators: summarizeValidators(spec.validators),
				callOptions: spec.callOptions,
				input: jsonSchema(spec.input),
				output: summarizeOutput(spec.output),
			})),
		};
	} catch {
		return {};
	}
}

export interface WorkflowPreparerDeps {
	client: Client;
	journal: Journal;
	voltAgent: VoltAgent;
	ownedWorkflows: Set<DurableWorkflow>;
	projectConfig?: AqvenConfig;
	resourceOverrides?: ProbeRuntimeOptions["resources"];
	stabilityOverrides?: ProbeRuntimeOptions["stability"];
	maxInFlightWindow: number;
	waitForBackpressure: () => Promise<void>;
	wrapEmbedderForQueue: (embedder: Embedder) => Embedder;
	buildAgent: (
		config: PlatformAgentConfig,
		inherited?: InheritedAgentDefaults,
	) => Agent;
}

export interface WorkflowPreparer {
	prepareProbeWorkflow: (
		probe: ProbeDefinition,
		options: { policy: ResolvedPolicy; modelOverride?: string },
	) => Promise<{ workflow: DurableWorkflow; probeHash: string }>;
	prepareProbeWorkflowUncached: (
		probe: ProbeDefinition,
		options: { policy: ResolvedPolicy; modelOverride?: string },
	) => Promise<{ workflow: DurableWorkflow; probeHash: string }>;
}

export function createWorkflowPreparer(
	deps: WorkflowPreparerDeps,
): WorkflowPreparer {
	const {
		client,
		journal,
		voltAgent,
		ownedWorkflows,
		projectConfig,
		resourceOverrides,
		stabilityOverrides,
		maxInFlightWindow,
		waitForBackpressure,
		wrapEmbedderForQueue,
		buildAgent,
	} = deps;

	const preparedWorkflowCache = new WeakMap<
		ProbeDefinition,
		Map<string, Promise<{ workflow: DurableWorkflow; probeHash: string }>>
	>();

	async function prepareProbeWorkflowUncached(
		probe: ProbeDefinition,
		options: {
			policy: ResolvedPolicy;
			modelOverride?: string;
		},
	): Promise<{ workflow: DurableWorkflow; probeHash: string }> {
		const { policy } = options;
		const agentFor = (config: PlatformAgentConfig) =>
			buildAgent(config, {
				modelOverride: options.modelOverride,
				defaultMaxRetries: policy.maxRetries,
				defaultRetryPolicy: policy.retry,
			});
		const rawProjectEmbedder = projectEmbedderOf(
			projectConfig,
			resourceOverrides?.embedder ?? stabilityOverrides?.embedder,
		);
		const resolvedEmbedder = rawProjectEmbedder
			? wrapEmbedderForQueue(rawProjectEmbedder)
			: undefined;
		const resolvedCache: WorkflowResources["cache"] =
			resourceOverrides?.cache !== undefined
				? resourceOverrides.cache
				: stabilityOverrides?.cache !== undefined
					? stabilityOverrides.cache
					: rawProjectEmbedder
						? createDbEmbeddingCache(client, rawProjectEmbedder)
						: undefined;
		const mergeResources: {
			embedder?: Embedder;
			cache?: WorkflowResources["cache"];
		} = {
			...(resolvedEmbedder ? { embedder: resolvedEmbedder } : {}),
			...(resolvedCache ? { cache: resolvedCache } : {}),
		};
		const resources: WorkflowResources = mergeResources;
		const rawConfig: Record<string, unknown> = {
			...(projectConfig?.config ?? {}),
			...(projectConfig?.probes?.[probe.id] ?? {}),
		};
		const workflowConfigSchema = (
			probe.workflow as { config?: z.ZodType } | undefined
		)?.config;
		const config: Record<string, unknown> =
			workflowConfigSchema && typeof workflowConfigSchema.parse === "function"
				? (workflowConfigSchema.parse(rawConfig) as Record<string, unknown>)
				: rawConfig;
		const { embedder: _overrideEmbedder, ...stabilityOverrideRest } =
			stabilityOverrides ?? {};
		const stability: WorkflowStabilityConfig = {
			...projectConfig?.config,
			...config,
			...stabilityOverrideRest,
			...resources,
			...(rawProjectEmbedder ? { embedder: rawProjectEmbedder } : {}),
		};
		const ctx: ProbeBuildContext = {
			agent: agentFor,
			inferences: Object.fromEntries(
				Object.entries({
					...(probe.workflow?.inferences ?? {}),
					...(probe.inferences ?? {}),
				}).map(([key, spec]) => [
					key,
					defineInference({ agent: agentFor }, spec as never),
				]),
			),
			policy,
		};
		const chain = withScope(
			{ policy, waitForBackpressure, maxInFlightWindow },
			() =>
				(probe.workflow
					? probe.workflow.build(ctx.inferences as never, {
							chain: createWorkflowChain(
								{
									id: probe.workflow.id ?? probe.id,
									name: probe.workflow.name ?? probe.id,
									input: probe.workflow.input,
									result: probe.workflow.result ?? z.any(),
									...(probe.workflow.suspendSchema !== undefined
										? { suspendSchema: probe.workflow.suspendSchema }
										: {}),
									...(probe.workflow.resumeSchema !== undefined
										? { resumeSchema: probe.workflow.resumeSchema }
										: {}),
								} as never,
								mergeResources,
							),
							resources,
							config,
							stability,
						})
					: (probe.build as (context: ProbeBuildContext) => RunnableChain)(
							ctx,
						)) as RunnableChain,
		);
		const workflow = (chain as DurableChain).toWorkflow();
		voltAgent.registerWorkflow(workflow as never);
		ownedWorkflows.add(workflow);
		const graph = probe.customGraph ?? serializeWorkflowGraph(chain);
		const probeHash = probe.sourceHash
			? contentHash({
					id: probe.id,
					version: String(probe.version),
					source: probe.sourceHash,
				})
			: contentHash(
					(probe.content
						? probe.content()
						: { id: probe.id, version: probe.version, graph }) as Record<
						string,
						unknown
					>,
				);
		const content = (
			probe.content
				? probe.content()
				: { id: probe.id, version: probe.version, graph }
		) as Record<string, unknown>;
		const contract = probeContractSnapshot(probe);
		await journal.registerDefinition({
			hash: probeHash,
			kind: probe.definitionKind ?? "probe",
			id: probe.id,
			version: String(probe.version),
			content: {
				...content,
				description: probe.description,
				graph,
				...summarizeProbeDefinition(probe),
				...(contract ? { contract } : {}),
			},
			graph,
		});
		return { workflow, probeHash };
	}

	async function prepareProbeWorkflow(
		probe: ProbeDefinition,
		options: {
			policy: ResolvedPolicy;
			modelOverride?: string;
		},
	): Promise<{ workflow: DurableWorkflow; probeHash: string }> {
		const sourceKey = probe.sourceHash
			? `src:${probe.sourceHash}`
			: probe.content
				? `cnt:${contentHash(probe.content() as Record<string, unknown>)}`
				: "graph";
		const cacheKey = JSON.stringify({
			id: probe.id,
			version: String(probe.version),
			sourceKey,
			policy: options.policy,
			modelOverride: options.modelOverride ?? null,
		});
		let byKey = preparedWorkflowCache.get(probe);
		if (!byKey) {
			byKey = new Map();
			preparedWorkflowCache.set(probe, byKey);
		}
		const hit = byKey.get(cacheKey);
		if (hit) return hit;
		const pending = prepareProbeWorkflowUncached(probe, options).catch(
			(err) => {
				byKey?.delete(cacheKey);
				throw err;
			},
		);
		byKey.set(cacheKey, pending);
		return pending;
	}

	return {
		prepareProbeWorkflow,
		prepareProbeWorkflowUncached,
	};
}
