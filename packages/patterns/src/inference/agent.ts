import type { Agent, PrepareStep, SupervisorConfig } from "@voltagent/core";
import type { ModelMessage } from "ai";
import { PatternConfigError } from "../errors";
import type {
	AqvenAgentMeta,
	DefinedAgent,
	InferenceRunOptions,
	InferenceSpec,
	PlatformAgentConfig,
	ToolLike,
} from "./types";

/** Non-enumerable symbol key used by `@aqven/runtime` to attach resolved agent metadata. */
export const AQVEN_AGENT_META_KEY = Symbol.for("aqven.agent.meta");

/** Read `@aqven/runtime` metadata attached to a materialized VoltAgent instance. */
export function getAqvenAgentMeta(agent: unknown): AqvenAgentMeta | undefined {
	if (!agent || (typeof agent !== "object" && typeof agent !== "function")) {
		return undefined;
	}
	return (agent as Record<symbol, AqvenAgentMeta | undefined>)[
		AQVEN_AGENT_META_KEY
	];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isAgentInstance(value: unknown): value is Agent {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as { generateText?: unknown }).generateText === "function"
	);
}

/**
 * Normalize AI SDK v6 provider-defined server tools (`{ type: "provider", id: "openrouter.web_search" }`)
 * that omit `.name` so VoltAgent's `BaseToolManager` registers them in `providerTools`
 * instead of silently dropping them.
 */
function normalizeToolItem(item: ToolLike): ToolLike {
	if (!item || typeof item !== "object") return item;
	const rec = item as {
		type?: unknown;
		id?: unknown;
		name?: unknown;
	};
	if (
		rec.type === "provider" &&
		typeof rec.id === "string" &&
		rec.id.length > 0 &&
		(typeof rec.name !== "string" || rec.name.length === 0)
	) {
		const sepIdx = Math.max(rec.id.lastIndexOf("."), rec.id.lastIndexOf(":"));
		const derivedName = sepIdx >= 0 ? rec.id.slice(sepIdx + 1) : rec.id;
		return Object.assign({}, item, {
			name: derivedName || rec.id,
		}) as ToolLike;
	}
	return item;
}

/** Deduplicate tools/toolkits by `(kind, name)` where later entries override earlier ones. */
export function deduplicateTools(items: readonly ToolLike[]): ToolLike[] {
	const indexByKey = new Map<string, number>();
	const result: ToolLike[] = [];
	for (const rawItem of items) {
		const item = normalizeToolItem(rawItem);
		if (item && typeof item === "object") {
			const rec = item as { name?: unknown; tools?: unknown };
			if (typeof rec.name === "string" && rec.name.length > 0) {
				const kind = Array.isArray(rec.tools) ? "toolkit" : "tool";
				const key = `${kind}:${rec.name}`;
				const existingIdx = indexByKey.get(key);
				if (existingIdx !== undefined) {
					result[existingIdx] = item;
					continue;
				}
				indexByKey.set(key, result.length);
			}
		}
		result.push(item);
	}
	return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value) as unknown;
	return proto === Object.prototype || proto === null;
}

function deepMergePlainRecords(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(base)) {
		result[key] = isPlainObject(value)
			? deepMergePlainRecords(value, {})
			: value;
	}
	for (const [key, value] of Object.entries(override)) {
		const prev = result[key];
		if (isPlainObject(prev) && isPlainObject(value)) {
			result[key] = deepMergePlainRecords(prev, value);
		} else {
			result[key] = isPlainObject(value)
				? deepMergePlainRecords(value, {})
				: value;
		}
	}
	return result;
}

function mergeOptionalRecord(
	base: Record<string, unknown> | undefined,
	override: Record<string, unknown> | undefined,
	hasOverride: boolean,
): Record<string, unknown> | undefined {
	if (hasOverride && override === undefined) return undefined;
	if (!base && !override) return undefined;
	return { ...(base ?? {}), ...(override ?? {}) };
}

export function mergeOptionalDeepRecord(
	base: Record<string, unknown> | undefined,
	override: Record<string, unknown> | undefined,
	hasOverride: boolean,
): Record<string, unknown> | undefined {
	if (hasOverride && override === undefined) return undefined;
	if (!base && !override) return undefined;
	return deepMergePlainRecords(base ?? {}, override ?? {});
}

/** Declare an immutable agent configuration with `.with(overrides)` cloning. */
export function defineAgent(config: PlatformAgentConfig): DefinedAgent {
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		throw new PatternConfigError("defineAgent requires a configuration object");
	}
	const cloned: PlatformAgentConfig = {
		...config,
		...(config.providerOptions !== undefined
			? { providerOptions: deepMergePlainRecords(config.providerOptions, {}) }
			: {}),
		...(config.callDefaults !== undefined
			? { callDefaults: deepMergePlainRecords(config.callDefaults, {}) }
			: {}),
		...(config.hooks !== undefined
			? { hooks: { ...(config.hooks as Record<string, unknown>) } }
			: {}),
		...(Array.isArray(config.tools) ? { tools: [...config.tools] } : {}),
		...(config.toolkits !== undefined
			? { toolkits: [...config.toolkits] }
			: {}),
		...(config.subAgents !== undefined
			? { subAgents: [...config.subAgents] }
			: {}),
		...(config.inputGuardrails !== undefined
			? { inputGuardrails: [...config.inputGuardrails] }
			: {}),
		...(config.outputGuardrails !== undefined
			? { outputGuardrails: [...config.outputGuardrails] }
			: {}),
		...(config.supervisorConfig !== undefined
			? { supervisorConfig: { ...config.supervisorConfig } }
			: {}),
	};
	Object.defineProperty(cloned, "with", {
		value: (overrides: Partial<PlatformAgentConfig>): DefinedAgent => {
			const providerOptions = mergeOptionalDeepRecord(
				cloned.providerOptions,
				overrides.providerOptions,
				"providerOptions" in overrides,
			);
			const callDefaults = mergeOptionalDeepRecord(
				cloned.callDefaults,
				overrides.callDefaults,
				"callDefaults" in overrides,
			);
			const hooks = mergeOptionalRecord(
				cloned.hooks as Record<string, unknown> | undefined,
				overrides.hooks as Record<string, unknown> | undefined,
				"hooks" in overrides,
			);
			const supervisorConfig = mergeOptionalRecord(
				cloned.supervisorConfig as Record<string, unknown> | undefined,
				overrides.supervisorConfig as Record<string, unknown> | undefined,
				"supervisorConfig" in overrides,
			) as SupervisorConfig | undefined;
			const {
				providerOptions: _prevProvider,
				callDefaults: _prevCall,
				hooks: _prevHooks,
				supervisorConfig: _prevSupervisor,
				...rest
			} = {
				...cloned,
				...overrides,
			};
			const next: PlatformAgentConfig = {
				...rest,
				...(providerOptions !== undefined ? { providerOptions } : {}),
				...(callDefaults !== undefined ? { callDefaults } : {}),
				...(hooks !== undefined ? { hooks } : {}),
				...(supervisorConfig !== undefined ? { supervisorConfig } : {}),
			};
			return defineAgent(next);
		},
		enumerable: false,
		writable: false,
		configurable: false,
	});
	return Object.freeze(cloned) as DefinedAgent;
}

export async function resolveToolLoopExecutionConfig<I, O>(params: {
	agent: Agent;
	resolvedAgent: PlatformAgentConfig | DefinedAgent | Agent;
	spec: InferenceSpec<I, O>;
	input: I;
	options?: InferenceRunOptions;
	onToolLoopMessages: (messages: ModelMessage[]) => void;
}): Promise<{
	mergedTools: ToolLike[] | undefined;
	toolsOrSubAgentsActive: boolean;
	explicitCallMaxSteps: number | undefined;
	guardedPrepareStep: PrepareStep | undefined;
}> {
	const { agent, resolvedAgent, spec, input, options, onToolLoopMessages } =
		params;
	const agentMeta = getAqvenAgentMeta(agent);
	const mcpTools = spec.mcp
		? ((await spec.mcp.getTools()) as readonly ToolLike[])
		: undefined;
	const resolvedSpecTools =
		typeof spec.tools === "function" ? await spec.tools(input) : spec.tools;
	const callOptionTools =
		options?.callOptions?.tools ?? spec.callOptions?.tools;
	const hasInferenceOrCallTools =
		(mcpTools !== undefined && mcpTools.length > 0) ||
		(resolvedSpecTools !== undefined && resolvedSpecTools.length > 0) ||
		(callOptionTools !== undefined && callOptionTools.length > 0);
	const mergedTools = hasInferenceOrCallTools
		? deduplicateTools([
				...(agentMeta?.baseTools ?? []),
				...(mcpTools ?? []),
				...(resolvedSpecTools ?? []),
				...(callOptionTools ?? []),
			])
		: undefined;
	const agentInstanceLike = agent as unknown as {
		getTools?: () => unknown[];
		getSubAgents?: () => unknown[];
		dynamicTools?: unknown;
		calculateMaxSteps?: () => number;
		maxSteps?: number;
		stopWhen?: unknown;
	};
	const agentHasToolsOrSubAgents =
		Boolean(agentMeta?.hasToolsOrSubAgents) ||
		Boolean(agentInstanceLike.dynamicTools) ||
		(typeof agentInstanceLike.getTools === "function" &&
			agentInstanceLike.getTools().length > 0) ||
		(typeof agentInstanceLike.getSubAgents === "function" &&
			agentInstanceLike.getSubAgents().length > 0);
	const toolsOrSubAgentsActive =
		agentHasToolsOrSubAgents || Boolean(mergedTools && mergedTools.length > 0);

	const explicitCallMaxSteps =
		options?.callOptions?.maxSteps ??
		spec.maxSteps ??
		spec.callOptions?.maxSteps;
	const hasCustomStopWhen =
		(options?.callOptions?.stopWhen ??
			spec.callOptions?.stopWhen ??
			(agentMeta?.hasCustomStopWhen ? true : undefined) ??
			agentInstanceLike.stopWhen) !== undefined;
	const agentMaxSteps =
		agentMeta?.configuredMaxSteps ??
		(!isAgentInstance(resolvedAgent)
			? (resolvedAgent as PlatformAgentConfig).maxSteps
			: undefined) ??
		(!hasCustomStopWhen
			? (agentMeta?.effectiveMaxSteps ??
				(typeof agentInstanceLike.calculateMaxSteps === "function"
					? agentInstanceLike.calculateMaxSteps()
					: agentInstanceLike.maxSteps))
			: undefined);
	const effectiveMaxSteps = explicitCallMaxSteps ?? agentMaxSteps;

	const userCallPrepareStep = (options?.callOptions?.prepareStep ??
		spec.callOptions?.prepareStep) as PrepareStep | undefined;
	const guardedPrepareStep: PrepareStep | undefined = toolsOrSubAgentsActive
		? async (stepArgs) => {
				if (
					stepArgs.stepNumber >= 1 &&
					Array.isArray(stepArgs.messages) &&
					stepArgs.messages.length > 0
				) {
					onToolLoopMessages([
						...(stepArgs.messages as unknown as ModelMessage[]),
					]);
				}
				const userRes = userCallPrepareStep
					? await userCallPrepareStep(stepArgs)
					: undefined;
				if (
					typeof effectiveMaxSteps === "number" &&
					Number.isFinite(effectiveMaxSteps) &&
					effectiveMaxSteps >= 2 &&
					stepArgs.stepNumber >= effectiveMaxSteps - 1
				) {
					return {
						...(userRes ?? {}),
						activeTools: userRes?.activeTools ?? [],
						toolChoice: userRes?.toolChoice ?? "none",
					};
				}
				if (
					userRes &&
					userRes.toolChoice === "none" &&
					userRes.activeTools === undefined
				) {
					return {
						...userRes,
						activeTools: [],
					};
				}
				return userRes;
			}
		: userCallPrepareStep;

	return {
		mergedTools,
		toolsOrSubAgentsActive,
		explicitCallMaxSteps,
		guardedPrepareStep,
	};
}
