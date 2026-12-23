/**
 * Scoped `Agent` construction with platform definition journaling, heterogeneous
 * fallback model wrapping, declarative `subAgents`, dynamic MCP tools, and
 * `AQVEN_AGENT_META_KEY` attachment.
 */
import { AttemptTimeoutError, contentHash } from "@aqven/core";
import type { Journal } from "@aqven/journal";
import {
	AQVEN_AGENT_META_KEY,
	type AqvenAgentMeta,
	DEFERRED_LOCAL_FILE_URLS_SYMBOL,
	type DeclarativeSubAgentEntry,
	type PlatformAgentConfig,
	type ToolLike,
	deduplicateTools,
} from "@aqven/patterns";
import {
	Agent,
	ModelProviderRegistry,
	type SubAgentConfig,
	createSubagent,
} from "@voltagent/core";
import type { z } from "zod";
import {
	extractRequestedModelId,
	isLiveLanguageModelInstance,
	nonEmptyString,
	serializeModelSpec,
} from "../llm";
import type { LlmCallInterceptor, LlmQueuePort } from "../ports/llm-port";
import {
	SYSTEM_APPEND_KEY,
	composeAgentHooks,
	createGuidanceAwareJournalHooks,
	wrapAgentGenerateText,
} from "./hook-composer";
import {
	DEFAULT_ATTEMPT_TIMEOUT_MS,
	type ModelExecutionMiddlewareContext,
	wrapModelTargetForExecution,
} from "./model-middleware";
import {
	type InheritedAgentDefaults,
	isAgentInstance,
	isPlainRecord,
} from "./types";

export const DEFAULT_MCP_GET_TOOLS_TIMEOUT_MS = 30_000;

async function getMcpToolsWithTimeout(
	getTools: () => Promise<unknown>,
	agentName: string,
	timeoutMs = DEFAULT_MCP_GET_TOOLS_TIMEOUT_MS,
): Promise<readonly ToolLike[]> {
	let rejectTimer: (err: Error) => void = () => {};
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		rejectTimer = reject;
	});
	const timer = setTimeout(() => {
		rejectTimer(
			new AttemptTimeoutError({
				class: "timeout",
				retryable: true,
				message: `MCP getTools() for agent "${agentName}" timed out after ${timeoutMs}ms`,
				causeChain: [],
			}),
		);
	}, timeoutMs);
	timer.unref?.();

	const toolsPromise = Promise.resolve(getTools());
	toolsPromise.catch(() => {});
	const resolved = await Promise.race([toolsPromise, timeoutPromise]).finally(
		() => clearTimeout(timer),
	);
	return Array.isArray(resolved) ? (resolved as readonly ToolLike[]) : [];
}

export interface AgentBuilderDeps {
	journal: Journal;
	llmQueue: LlmQueuePort;
	llmCallInterceptor: LlmCallInterceptor;
	modelFactory?: (modelId: string) => unknown;
}

export interface AgentBuilder {
	agentModels: string[];
	buildAgent: (
		rawConfig: PlatformAgentConfig,
		inherited?: InheritedAgentDefaults,
	) => Agent;
	agent: (config: PlatformAgentConfig) => Agent;
}

export function createAgentBuilder(deps: AgentBuilderDeps): AgentBuilder {
	const { journal, llmQueue, llmCallInterceptor, modelFactory } = deps;
	const agentModels: string[] = [];

	const resolveModelRef = (rawModel: unknown): unknown => {
		if (modelFactory) {
			if (typeof rawModel === "string") {
				return modelFactory(rawModel);
			}
			if (isLiveLanguageModelInstance(rawModel)) {
				return modelFactory(nonEmptyString(rawModel.modelId) ?? "custom");
			}
			return rawModel;
		}
		if (typeof rawModel === "string") {
			return ModelProviderRegistry.getInstance().resolveLanguageModel(rawModel);
		}
		return rawModel;
	};

	function buildAgent(
		rawConfig: PlatformAgentConfig,
		inherited?: InheritedAgentDefaults,
	): Agent {
		const config: PlatformAgentConfig = inherited
			? {
					...rawConfig,
					model: inherited.modelOverride ?? rawConfig.model,
					maxRetries: rawConfig.maxRetries ?? inherited.defaultMaxRetries,
					retryPolicy: rawConfig.retryPolicy ?? inherited.defaultRetryPolicy,
				}
			: rawConfig;

		const modelRequested = extractRequestedModelId(config.model);
		const serializedModelSpec = serializeModelSpec(config.model);
		if (modelRequested && !agentModels.includes(modelRequested)) {
			agentModels.push(modelRequested);
		}

		void journal
			.registerDefinition({
				hash: contentHash({
					kind: "agent",
					name: config.name,
					instructions: config.instructions,
					model: serializedModelSpec ?? modelRequested ?? "custom",
				}),
				kind: "agent",
				id: config.name,
				version: "1",
				content: {
					name: config.name,
					instructions: config.instructions,
					model: modelRequested ?? "custom",
					...(serializedModelSpec !== undefined &&
					typeof serializedModelSpec !== "string"
						? { modelSpec: serializedModelSpec }
						: {}),
				},
			})
			.catch(() => {
				// registration is idempotent; failures must not break agent creation
			});

		const journalHooks = createGuidanceAwareJournalHooks(journal, {
			agentName: config.name,
			modelRequested,
		});
		const mergedHooks = composeAgentHooks(journalHooks, config.hooks);

		const middlewareCtx: ModelExecutionMiddlewareContext = {
			agentName: config.name,
			agentProviderOptions: isPlainRecord(config.providerOptions)
				? config.providerOptions
				: undefined,
			attemptTimeoutMs: config.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS,
			llmQueue,
			llmCallInterceptor,
			resolveModelRef,
		};

		// Preserve Array structure when config.model is VoltAgent's fallback list
		// so VoltAgent executes fallback candidates and triggers hooks.onFallback.
		const timedModel = Array.isArray(config.model)
			? config.model.map((entry) => {
					const entryLabel =
						extractRequestedModelId(entry.model) ??
						entry.id ??
						String(modelRequested);
					const entryProviderOptions = isPlainRecord(
						(entry as { providerOptions?: unknown }).providerOptions,
					)
						? ((entry as { providerOptions: Record<string, unknown> })
								.providerOptions as Record<string, unknown>)
						: undefined;
					return {
						...entry,
						maxRetries: 0,
						model: wrapModelTargetForExecution(
							middlewareCtx,
							entry.model,
							entryLabel,
							entry.maxRetries ?? config.maxRetries ?? 0,
							entryProviderOptions,
						),
					};
				})
			: wrapModelTargetForExecution(
					middlewareCtx,
					config.model,
					modelRequested ?? "undefined",
					config.maxRetries ?? 0,
				);

		const materializeSubAgentEntry = (
			entry: DeclarativeSubAgentEntry,
		): SubAgentConfig => {
			if (isAgentInstance(entry)) {
				return createSubagent({
					agent: entry,
					method: "generateText",
				});
			}
			if (
				isPlainRecord(entry) &&
				"agent" in entry &&
				entry.agent &&
				typeof entry.agent === "object"
			) {
				const wrapper = entry as {
					agent: PlatformAgentConfig | Agent;
					method?:
						| "generateText"
						| "streamText"
						| "generateObject"
						| "streamObject";
					schema?: unknown;
					options?: Record<string, unknown>;
				};
				const childAgent = isAgentInstance(wrapper.agent)
					? wrapper.agent
					: buildAgent(wrapper.agent, inherited);
				const method = wrapper.method ?? "generateText";
				if (method === "generateObject" || method === "streamObject") {
					return createSubagent({
						agent: childAgent,
						method,
						schema: wrapper.schema as z.ZodType,
						...(wrapper.options !== undefined
							? { options: wrapper.options }
							: {}),
					} as never);
				}
				return createSubagent({
					agent: childAgent,
					method,
					...(wrapper.options !== undefined
						? { options: wrapper.options }
						: {}),
				} as never);
			}
			const childAgent = buildAgent(entry as PlatformAgentConfig, inherited);
			return createSubagent({
				agent: childAgent,
				method: "generateText",
			});
		};

		const materializedSubAgents =
			config.subAgents && config.subAgents.length > 0
				? config.subAgents.map(materializeSubAgentEntry)
				: undefined;

		const resolvedToolsOption =
			config.mcp !== undefined
				? async (dynOptions: unknown) => {
						const baseList =
							typeof config.tools === "function"
								? await config.tools(dynOptions)
								: (config.tools ?? []);
						const mcpTools = config.mcp
							? await getMcpToolsWithTimeout(
									() => config.mcp?.getTools() ?? Promise.resolve([]),
									config.name,
								)
							: [];
						return deduplicateTools([
							...(baseList as readonly ToolLike[]),
							...mcpTools,
						]);
					}
				: typeof config.tools === "function"
					? config.tools
					: config.tools !== undefined
						? [...config.tools]
						: undefined;

		const baseInstructions = config.instructions ?? "";
		const builtAgent = new Agent({
			name: config.name,
			...(config.purpose !== undefined ? { purpose: config.purpose } : {}),
			instructions: ({
				context,
			}: { context: Map<string | symbol, unknown> }) => {
				const extra = context.get(SYSTEM_APPEND_KEY);
				if (typeof extra === "string" && extra.trim().length > 0) {
					return baseInstructions.trim().length > 0
						? `${baseInstructions}\n\n${extra}`
						: extra;
				}
				return baseInstructions;
			},
			model: timedModel as never,
			memory: false,
			// Retries belong to the platform (timedModel): every retry is journaled
			// via an llm_retry event. VoltAgent-level retries are disabled because
			// they bypass journaling.
			maxRetries: 0,
			hooks: mergedHooks as never,
			...(config.temperature !== undefined
				? { temperature: config.temperature }
				: {}),
			...(config.maxOutputTokens !== undefined
				? { maxOutputTokens: config.maxOutputTokens }
				: {}),
			...(config.maxSteps !== undefined ? { maxSteps: config.maxSteps } : {}),
			...(config.inputGuardrails !== undefined
				? { inputGuardrails: [...config.inputGuardrails] }
				: {}),
			...(config.outputGuardrails !== undefined
				? { outputGuardrails: [...config.outputGuardrails] }
				: {}),
			...(resolvedToolsOption !== undefined
				? { tools: resolvedToolsOption as never }
				: {}),
			...(config.toolkits !== undefined
				? { toolkits: [...config.toolkits] }
				: {}),
			...(materializedSubAgents !== undefined
				? { subAgents: materializedSubAgents }
				: {}),
			...(config.supervisorConfig !== undefined
				? { supervisorConfig: config.supervisorConfig }
				: {}),
			...(config.toolRouting !== undefined
				? { toolRouting: config.toolRouting }
				: {}),
			...(config.workspace !== undefined
				? { workspace: config.workspace }
				: {}),
			...(config.workspaceToolkits !== undefined
				? { workspaceToolkits: config.workspaceToolkits }
				: {}),
			...(config.stopWhen !== undefined ? { stopWhen: config.stopWhen } : {}),
			...(config.prepareStep !== undefined
				? { prepareStep: config.prepareStep }
				: {}),
		});

		const hasToolsOrSubAgents = Boolean(
			(Array.isArray(config.tools) && config.tools.length > 0) ||
				typeof config.tools === "function" ||
				config.mcp !== undefined ||
				(config.toolkits && config.toolkits.length > 0) ||
				(materializedSubAgents && materializedSubAgents.length > 0) ||
				(config.toolRouting && typeof config.toolRouting === "object") ||
				(config.workspace && config.workspaceToolkits !== false),
		);
		const agentMeta: AqvenAgentMeta = {
			...(config.maxSteps !== undefined
				? { configuredMaxSteps: config.maxSteps }
				: {}),
			effectiveMaxSteps: builtAgent.maxSteps,
			hasToolsOrSubAgents,
			hasCustomStopWhen: config.stopWhen !== undefined,
			...(Array.isArray(config.tools) && config.tools.length > 0
				? { baseTools: [...config.tools] }
				: {}),
		};
		Object.defineProperty(builtAgent, AQVEN_AGENT_META_KEY, {
			value: agentMeta,
			enumerable: false,
			writable: false,
			configurable: true,
		});
		Object.defineProperty(builtAgent, DEFERRED_LOCAL_FILE_URLS_SYMBOL, {
			value: true,
			enumerable: false,
			writable: false,
			configurable: true,
		});

		wrapAgentGenerateText({
			builtAgent,
			config,
			journalHooks,
			mergedHooks,
		});

		return builtAgent;
	}

	return {
		agentModels,
		buildAgent,
		agent: (config: PlatformAgentConfig) => buildAgent(config),
	};
}
