import { currentScope } from "@aqven/core";
import {
	Agent as VoltAgent,
	type Workflow,
	WorkflowRegistry,
} from "@voltagent/core";
import { z } from "zod";
import type { DefinedWorkflow } from "../define-workflow";
import { PatternExecutionError } from "../errors";
import { type PlatformAgentConfig, defineInference } from "../inference/index";
import type { MergeRuntimeResources } from "../merge";
import { createStepSuspendController } from "../step";
import { createWorkflowChain } from "./chain-builder";
import type { SubWorkflowOptions } from "./chain-types";
import { isPlainRecord } from "./step-context";

export function isDefinedWorkflow(
	value: unknown,
): value is DefinedWorkflow<never, z.ZodTypeAny, z.ZodTypeAny> {
	return (
		isPlainRecord(value) &&
		typeof value.build === "function" &&
		isPlainRecord(value.inferences)
	);
}

function isAgentLike(value: unknown): value is VoltAgent {
	return (
		isPlainRecord(value) &&
		typeof (value as { generateText?: unknown }).generateText === "function"
	);
}

export function materializeSubWorkflow(
	defined: DefinedWorkflow<never, z.ZodTypeAny, z.ZodTypeAny>,
	resources: MergeRuntimeResources | undefined,
	options?: SubWorkflowOptions,
): Workflow<z.ZodTypeAny, z.ZodTypeAny> {
	const effectiveResources = options?.resources ?? resources;
	const agentFactory =
		options?.agent ??
		((cfg: PlatformAgentConfig) =>
			new VoltAgent({
				name: cfg.name,
				instructions: cfg.instructions,
				model: cfg.model as never,
				...(cfg.maxRetries !== undefined ? { maxRetries: cfg.maxRetries } : {}),
				...(cfg.maxOutputTokens !== undefined
					? { maxOutputTokens: cfg.maxOutputTokens }
					: {}),
				...(cfg.temperature !== undefined
					? { temperature: cfg.temperature }
					: {}),
			}));
	const materializedDeps: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(defined.inferences)) {
		if (options?.deps && key in options.deps) {
			materializedDeps[key] = options.deps[key];
			continue;
		}
		if (isPlainRecord(entry) && typeof entry.run === "function") {
			materializedDeps[key] = entry;
			continue;
		}
		if (isPlainRecord(entry) && "agent" in entry) {
			materializedDeps[key] = isAgentLike(entry.agent)
				? defineInference(entry as never)
				: defineInference({ agent: agentFactory }, entry as never);
			continue;
		}
		materializedDeps[key] = entry;
	}
	const subId = defined.id ?? "sub-workflow";
	const subChain = createWorkflowChain(
		{
			id: subId,
			name: defined.name ?? subId,
			input: defined.input ?? z.any(),
			result: defined.result ?? z.any(),
			...(defined.suspendSchema !== undefined
				? { suspendSchema: defined.suspendSchema }
				: {}),
			...(defined.resumeSchema !== undefined
				? { resumeSchema: defined.resumeSchema }
				: {}),
		},
		effectiveResources,
	);
	const built = defined.build(materializedDeps as never, {
		chain: subChain as never,
		resources: effectiveResources,
		config: options?.config,
	}) as { toWorkflow?: () => Workflow<z.ZodTypeAny, z.ZodTypeAny> };
	return typeof built?.toWorkflow === "function"
		? built.toWorkflow()
		: (built as unknown as Workflow<z.ZodTypeAny, z.ZodTypeAny>);
}

export function resolveSubWorkflow(
	workflowOrDefined: unknown,
	resources: MergeRuntimeResources | undefined,
	options?: SubWorkflowOptions,
): Workflow<z.ZodTypeAny, z.ZodTypeAny> {
	if (
		isPlainRecord(workflowOrDefined) &&
		typeof workflowOrDefined.toWorkflow === "function"
	) {
		return (
			workflowOrDefined.toWorkflow as () => Workflow<z.ZodTypeAny, z.ZodTypeAny>
		)();
	}
	if (isDefinedWorkflow(workflowOrDefined)) {
		return materializeSubWorkflow(workflowOrDefined, resources, options);
	}
	return workflowOrDefined as Workflow<z.ZodTypeAny, z.ZodTypeAny>;
}

export function createDurableSubWorkflowStep(
	subWorkflow: Workflow<z.ZodTypeAny, z.ZodTypeAny>,
	stepId?: string,
	itemKeySuffix?: () => string | undefined,
): Record<string, unknown> {
	const resolvedId = stepId ?? subWorkflow.id;
	return {
		type: "workflow",
		workflow: subWorkflow,
		id: resolvedId,
		name: subWorkflow.name,
		purpose: subWorkflow.purpose,
		execute: async (rawContext: Record<string, unknown>) => {
			const registry = WorkflowRegistry.getInstance();
			if (!registry.getWorkflow(subWorkflow.id)) {
				(
					subWorkflow as unknown as {
						createSuspendController?: typeof createStepSuspendController;
					}
				).createSuspendController = createStepSuspendController;
				registry.registerWorkflow(subWorkflow as never);
			}
			const state = isPlainRecord(rawContext.state) ? rawContext.state : {};
			const parentExecutionId =
				typeof state.executionId === "string" && state.executionId.length > 0
					? state.executionId
					: (currentScope()?.runId ?? "exec");
			const suffix = itemKeySuffix?.();
			const childExecutionId = suffix
				? `${parentExecutionId}::sub::${resolvedId}::${suffix}`
				: `${parentExecutionId}::sub::${resolvedId}`;
			const memory = (
				subWorkflow as unknown as {
					memory?: {
						getWorkflowState?: (
							id: string,
						) => Promise<{ status?: string } | null>;
					};
				}
			).memory;
			const existingChildState =
				rawContext.resumeData !== undefined && memory?.getWorkflowState
					? await memory.getWorkflowState(childExecutionId)
					: null;
			const outcome =
				rawContext.resumeData !== undefined &&
				existingChildState?.status === "suspended"
					? await registry.resumeSuspendedWorkflow(
							subWorkflow.id,
							childExecutionId,
							rawContext.resumeData,
						)
					: await subWorkflow.run(rawContext.data, {
							active: state.active as number | undefined,
							executionId: childExecutionId,
							checkpointInterval: 1,
							suspendController: createStepSuspendController(),
							conversationId: state.conversationId as string | undefined,
							userId: state.userId as string | undefined,
							context: state.context as
								| Map<string | symbol, unknown>
								| undefined,
						} as never);
			if (!outcome) {
				throw new PatternExecutionError(
					`Sub-workflow "${subWorkflow.id}" produced no outcome`,
				);
			}
			if (outcome.status === "suspended") {
				const suspendFn = rawContext.suspend as
					| ((reason?: string, suspendData?: unknown) => Promise<never>)
					| undefined;
				if (!suspendFn) {
					throw new PatternExecutionError("WORKFLOW_SUSPENDED");
				}
				return await suspendFn(
					outcome.suspension?.reason ?? `Stage "${resolvedId}" suspended`,
					outcome.suspension?.suspendData,
				);
			}
			if (
				outcome.status === "error" ||
				String(outcome.status) === "failed" ||
				outcome.error
			) {
				throw outcome.error instanceof Error
					? outcome.error
					: new PatternExecutionError(
							String(
								outcome.error ?? `Sub-workflow "${subWorkflow.id}" failed`,
							),
						);
			}
			return outcome.result;
		},
	};
}
