import type { RetryPolicyName } from "@aqven/core";
import type {
	Agent,
	AgentHooks,
	AgentModelValue,
	AllowedVariableValue,
	ExtractVariableNames,
	InputGuardrail,
	MCPConfiguration,
	OutputGuardrail,
	PrepareStep,
	ProviderTool,
	StopWhen,
	SubAgentConfig,
	SupervisorConfig,
	Tool,
	ToolRoutingConfig,
	Toolkit,
	VercelTool,
	Workspace,
	WorkspaceConfig,
	WorkspaceToolkitOptions,
} from "@voltagent/core";
import type { ModelMessage, UIMessage } from "ai";
import type { z } from "zod";
import type { WithCompleteness } from "../allowed";
import type { ResolveValidator } from "../validators";

/** Any VoltAgent tool, AI SDK tool, provider tool, or toolkit accepted by agents and inferences. */
// biome-ignore lint/suspicious/noExplicitAny: matches VoltAgent's heterogeneous Tool<any, any> collection contract
export type ToolLike = Tool<any, any> | Toolkit | ProviderTool | VercelTool;

/** Dynamic tool resolver compatible with VoltAgent's DynamicValue. */
export type DynamicToolsFn = (
	// biome-ignore lint/suspicious/noExplicitAny: matches VoltAgent DynamicValue callback parameter
	options: any,
) =>
	| readonly ToolLike[]
	| ToolLike[]
	| Promise<readonly ToolLike[] | ToolLike[]>;

/** MCP tool provider (VoltAgent `MCPConfiguration` or any compatible `{ getTools() }` object). */
export type McpToolSource =
	| MCPConfiguration
	| {
			getTools: () => Promise<readonly unknown[]> | Promise<unknown[]>;
	  };

/** Declarative or pre-materialized subagent entry accepted on `PlatformAgentConfig.subAgents`. */
export type DeclarativeSubAgentEntry =
	| DefinedAgent
	| PlatformAgentConfig
	| Agent
	| SubAgentConfig
	| {
			agent: DefinedAgent | PlatformAgentConfig | Agent;
			method?:
				| "generateText"
				| "streamText"
				| "generateObject"
				| "streamObject";
			schema?: unknown;
			options?: Record<string, unknown>;
	  };

export interface AqvenAgentMeta {
	configuredMaxSteps?: number;
	effectiveMaxSteps?: number;
	hasToolsOrSubAgents: boolean;
	hasCustomStopWhen: boolean;
	baseTools?: readonly ToolLike[];
}

/** Per-model entry in a VoltAgent model fallback list (`PlatformAgentConfig.model`). */
export interface PlatformModelFallbackEntry {
	id?: string;
	model: AgentModelValue;
	maxRetries?: number;
	enabled?: boolean;
	/** Per-candidate provider routing options overriding agent-level `providerOptions` when this fallback model executes. */
	providerOptions?: Record<string, unknown>;
}

/** Agent configuration (created by the runtime factory when declarative). */
export interface PlatformAgentConfig {
	name: string;
	instructions: string;
	/** AI SDK `LanguageModel` instance, VoltAgent fallback list, or model router ID ("provider/model"). */
	model: AgentModelValue | readonly PlatformModelFallbackEntry[] | object;
	/** Default provider options merged into every generateText call. */
	providerOptions?: Record<string, unknown>;
	/** Default per-call options (temperature, maxTokens, …). */
	callDefaults?: Record<string, unknown>;
	maxRetries?: number;
	/** Selected retry policy; aggressive keeps retrying only rate_limited until success. */
	retryPolicy?: RetryPolicyName;
	/**
	 * Per-LLM-call timeout in ms (default: runtime applies 300_000). Without a
	 * timeout a stalled provider connection hangs the run FOREVER. On
	 * timeout the call fails with a normal error and the retry policy retries
	 * it — a degraded attempt, never a hung run.
	 */
	attemptTimeoutMs?: number;
	hooks?: AgentHooks | Record<string, unknown>;
	inputGuardrails?: InputGuardrail[];
	// biome-ignore lint/suspicious/noExplicitAny: allows typed OutputGuardrail<T> entries in arrays
	outputGuardrails?: OutputGuardrail<any>[];
	tools?: readonly ToolLike[] | DynamicToolsFn;
	toolkits?: readonly Toolkit[];
	subAgents?: readonly DeclarativeSubAgentEntry[];
	supervisorConfig?: SupervisorConfig;
	toolRouting?: ToolRoutingConfig | false;
	workspace?: Workspace | WorkspaceConfig | false;
	workspaceToolkits?: WorkspaceToolkitOptions | false;
	mcp?: McpToolSource;
	stopWhen?: StopWhen;
	prepareStep?: PrepareStep;
	temperature?: number;
	maxOutputTokens?: number;
	maxSteps?: number;
	purpose?: string;
}

/** Immutable agent declaration with `.with(overrides)` cloning support. */
export interface DefinedAgent extends PlatformAgentConfig {
	readonly with: (overrides: Partial<PlatformAgentConfig>) => DefinedAgent;
}

/** Minimal context the declarative form needs (agent factory only). */
export interface AgentFactoryContext {
	agent: (config: PlatformAgentConfig) => Agent;
}

/** Per-call VoltAgent / AI SDK generation options forwarded through `defineInference`. */
export interface InferenceCallOptions extends Record<string, unknown> {
	maxSteps?: number;
	tools?: readonly ToolLike[];
	toolRouting?: ToolRoutingConfig | false;
	hooks?: AgentHooks;
	inputGuardrails?: InputGuardrail[];
	// biome-ignore lint/suspicious/noExplicitAny: allows typed OutputGuardrail<T> entries in arrays
	outputGuardrails?: OutputGuardrail<any>[];
	stopWhen?: StopWhen;
	prepareStep?: PrepareStep;
	toolChoice?: unknown;
	providerOptions?: Record<string, unknown>;
}

/** Per-inference tools: static array or sync/async input-dependent factory. */
export type InferenceToolsSpec<I> =
	| readonly ToolLike[]
	| ((
			input: I,
	  ) =>
			| readonly ToolLike[]
			| ToolLike[]
			| Promise<readonly ToolLike[] | ToolLike[]>);

export interface InferenceRunOptions {
	callOptions?: InferenceCallOptions;
	/** Prompt override for this call — used by repair loops (feedback turn). */
	promptOverride?: string;
	/** Explicit extra system instructions merged into this call's system message. */
	system?: string;
	/** When true alongside `messages`, delivers this inference's resolved full prompt in `system` instead of appending a trailing user turn. */
	systemPrompt?: boolean;
	/** Verbatim message history replacing the rendered prompt. Schema repair appends feedback. */
	messages?: UIMessage[] | ModelMessage[];
	/** Prior conversation history before this call's rendered prompt (including schema format,
	 * prompted enums, and allowed sets), appended as the final user turn. */
	history?: UIMessage[];
}

export interface InferenceResult<O> {
	output: O;
	usage: unknown;
	response: unknown;
	providerMetadata: unknown;
}

export interface ValidateIssue {
	path?: (string | number)[];
	message: string;
	code?: string;
}

export type ValidateIssueEntry = string | ValidateIssue;

export type ValidateResult =
	| undefined
	| boolean
	| string
	| ValidateIssue
	| readonly ValidateIssueEntry[]
	| { valid: boolean; issues?: readonly ValidateIssueEntry[] }
	| { pass: boolean; issues?: readonly ValidateIssueEntry[] }
	| { ok: boolean; issues?: readonly ValidateIssueEntry[] };

export type ValidateVerdict = ValidateResult;

export interface ValidateContext<I = unknown, O = unknown> {
	output: O;
	input: I;
	valuesOf: (name: string) => string[];
	allowed: AllowedEnumMap;
}

export type ValidateFn<I = unknown, O = unknown> =
	| ((context: ValidateContext<I, O>) => ValidateResult)
	| ((context: ValidateContext<I, O>) => void);

export type PromptVarKey<Template extends string> = [
	ExtractVariableNames<Template>,
] extends [never]
	? string
	: ExtractVariableNames<Template>;

export interface PromptBundle<I = unknown, Template extends string = string> {
	template: (
		vars?: Partial<Record<PromptVarKey<Template>, AllowedVariableValue>>,
	) => string;
	vars: Record<string, (input: I) => unknown>;
	source: Template;
	requiredKeys: readonly string[];
	/** Explicit var keys declared in `vars` (excludes auto-synthesized input passthroughs). */
	declaredVarKeys?: readonly string[];
	build: (input: I) => string;
}

export type PromptDefinition<
	I = unknown,
	Template extends string = string,
> = PromptBundle<I, Template>;

export type MissingPromptVarKeys<I, Template extends string> = [
	ExtractVariableNames<Template>,
] extends [never]
	? never
	: I extends object
		? Exclude<ExtractVariableNames<Template>, keyof I>
		: ExtractVariableNames<Template>;

export type InlinePromptSpec<I, Template extends string = string> = {
	template: Template;
	vars?: Partial<Record<string, (input: I) => unknown>>;
} & ([ExtractVariableNames<Template>] extends [never]
	? unknown
	: I extends Record<string, unknown>
		? [Exclude<ExtractVariableNames<Template>, keyof I>] extends [never]
			? unknown
			: {
					vars: Record<
						Exclude<ExtractVariableNames<Template>, keyof I>,
						(input: I) => unknown
					>;
				}
		: {
				vars: Record<ExtractVariableNames<Template>, (input: I) => unknown>;
			});

export type PromptSpec<I> = ((input: I) => string) | PromptBundle<I, string>;

export type AllowedSetSelectors<I> = Record<
	string,
	(input: I) => readonly string[]
>;

export type AllowedEnumMap = Record<string, z.ZodType<string>>;

export type InferenceOutputSpec<I, O> =
	| z.ZodType<O>
	| WithCompleteness<z.ZodType<O>>
	| ((input: I) => z.ZodType<O>)
	| ((allowed: { input: I; allowed: AllowedEnumMap }) => z.ZodType<O>);

export interface InferenceSpec<I, O> {
	id?: string;
	agent: PlatformAgentConfig | DefinedAgent | Agent;
	model?: AgentModelValue | object;
	prompt?:
		| PromptSpec<I>
		| {
				template: string;
				vars?: Record<string, (input: I) => unknown>;
				variables?: Record<string, string>;
		  };
	/** Optional multimodal message builder receiving validated/prepared input and rendered prompt. */
	messages?: (input: I, renderedPrompt: string) => ModelMessage[];
	input?: z.ZodType<I>;
	prepare?: (input: I) => unknown | Promise<unknown>;
	allowedSets?: AllowedSetSelectors<I>;
	output: InferenceOutputSpec<I, O>;
	/** Resolve-time validators attached to the resolved output schema. */
	validators?: Array<ResolveValidator<O>>;
	/** Typed validation callback run against parsed output + input. */
	validate?: ValidateFn<I, O>;
	/** Static tools or sync/async input-scoped tool factory resolved at execution time. */
	tools?: InferenceToolsSpec<I>;
	/** MCP tool provider resolved at execution time (never during dry-build / probe validate). */
	mcp?: McpToolSource;
	/** Maximum tool-loop steps for this inference (overrides agent default). */
	maxSteps?: number;
	callOptions?: InferenceCallOptions;
	/** Inference-level repair for schema_validation/parse failures (default: 2 rounds). */
	repair?: { maxRounds?: number };
	/** Clean retry budget for truncated outputs (finishReason: "length"), without repair feedback (default: 1, or 0 when agent disables retries). */
	retry?: { truncated?: number };
	maxRounds?: number;
}

export interface InferenceDefinition<I, O> {
	id?: string;
	agent: Agent;
	prompt: (input: I) => string;
	promptSpec?: PromptSpec<I>;
	messages?: (input: I, renderedPrompt: string) => ModelMessage[];
	input?: z.ZodType<I>;
	output: z.ZodType<O> | ((input: I) => z.ZodType<O>);
	allowedSets?: AllowedSetSelectors<I>;
	validators?: Array<ResolveValidator<O>>;
	tools?: InferenceToolsSpec<I>;
	mcp?: McpToolSource;
	maxSteps?: number;
	callOptions?: InferenceCallOptions;
	run: (input: I, options?: InferenceRunOptions) => Promise<O>;
	runDetailed: (
		input: I,
		options?: InferenceRunOptions,
	) => Promise<InferenceResult<O>>;
	with?(overrides: Partial<InferenceSpec<I, O>>): InferenceDefinition<I, O>;
	withOverrides(
		overrides: Partial<InferenceSpec<I, O>>,
	): InferenceDefinition<I, O>;
}

/** Materialized inference definition returned by `defineInference`, always exposing `.with`. */
export interface RunnableInferenceDefinition<I, O>
	extends InferenceDefinition<I, O> {
	with(
		overrides: Partial<InferenceSpec<I, O>>,
	): RunnableInferenceDefinition<I, O>;
	withOverrides(
		overrides: Partial<InferenceSpec<I, O>>,
	): RunnableInferenceDefinition<I, O>;
}

/** Unmaterialized declarative inference spec with `.with(overrides)`. */
export interface DeclaredInference<I, O> extends InferenceSpec<I, O> {
	with(overrides: Partial<InferenceSpec<I, O>>): DeclaredInference<I, O>;
	withOverrides(
		overrides: Partial<InferenceSpec<I, O>>,
	): DeclaredInference<I, O>;
}

export interface PreparedInferenceExecution<I = unknown, O = unknown> {
	input: I;
	schema: z.ZodType<O>;
	rawAllowedSets: Record<string, string[]> | undefined;
	fullPrompt: string;
}

export type DeclarativeInferenceBase<I, O, Template extends string = string> = {
	id?: string;
	input?: z.ZodType<I>;
	prepare?: (input: I) => unknown | Promise<unknown>;
	prompt?: PromptSpec<I> | InlinePromptSpec<I, Template>;
	messages?: (input: I, renderedPrompt: string) => ModelMessage[];
	allowedSets?: AllowedSetSelectors<I>;
	validators?: Array<ResolveValidator<O>>;
	validate?: ValidateFn<I, O>;
	tools?: InferenceToolsSpec<I>;
	mcp?: McpToolSource;
	maxSteps?: number;
	callOptions?: InferenceCallOptions;
	repair?: { maxRounds?: number };
	retry?: { truncated?: number };
	maxRounds?: number;
} & (
	| { output: InferenceOutputSpec<I, O>; schema?: never }
	| { schema: InferenceOutputSpec<I, O>; output?: never }
);

export type DeclarativeInferenceConfig<
	I,
	O,
	Template extends string = string,
> = DeclarativeInferenceBase<I, O, Template> & {
	agent?: PlatformAgentConfig | DefinedAgent | Agent;
	model?: string | object;
};
