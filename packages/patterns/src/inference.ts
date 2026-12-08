import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyError, currentScope } from "@aqven/core";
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
import { createPrompt } from "@voltagent/core";
import type { ModelMessage, UIMessage } from "ai";
import { Output, jsonSchema, zodSchema } from "ai";
import { z } from "zod";
import {
	ALLOWED_FIELD_META_KEY,
	type WithCompleteness,
	allowedValuesOf,
	isWithCompleteness,
	resolveAllowedSets,
} from "./allowed";
import {
	collectPromptedEnums,
	renderPromptedEnums,
	renderSchemaFormat,
} from "./describe";
import { exactlyCovers } from "./refine";
import type { ResolveContext, ResolveValidator } from "./validators";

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

/** Non-enumerable symbol key used by `@aqven/runtime` to attach resolved agent metadata. */
export const AQVEN_AGENT_META_KEY = Symbol.for("aqven.agent.meta");

export interface AqvenAgentMeta {
	configuredMaxSteps?: number;
	effectiveMaxSteps?: number;
	hasToolsOrSubAgents: boolean;
	hasCustomStopWhen: boolean;
	baseTools?: readonly ToolLike[];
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

function mergeOptionalDeepRecord(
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
		throw new Error("defineAgent requires a configuration object");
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

/** Minimal context the declarative form needs (agent factory only). */
export interface AgentFactoryContext {
	agent: (config: PlatformAgentConfig) => Agent;
}

/**
 * inference = agent + prompt + input + output for ONE LLM call.
 * Two usage forms:
 *
 * 1) Declarative (recommended): defineInference(ctx, spec) — agent as config
 *    (created via the journaled ctx factory), prompt as template+vars or fn,
 *    allowed-set as selectors:
 *
 *    defineInference(ctx, {
 *      agent: classifierAgent,
 *      prompt: { template: classifyPrompt, vars: { items: (i) => i.items } },
 *      input: classifyInputSchema,
 *      allowedSets: { itemId: (i) => i.items.map((item) => item.itemId) },
 *      output: classifyOutputSchema,
 *    })
 *
 * 2) Manual: defineInference(config) with an already-created agent instance.
 */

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

export type ValidateResult =
	| undefined
	| boolean
	| string
	| ValidateIssue
	| readonly ValidateIssue[]
	| { valid: boolean; issues?: readonly ValidateIssue[] }
	| { pass: boolean; issues?: readonly ValidateIssue[] }
	| { ok: boolean; issues?: readonly ValidateIssue[] };

export interface ValidateContext<I = unknown, O = unknown> {
	output: O;
	input: I;
	valuesOf: (name: string) => string[];
	allowed: AllowedEnumMap;
}

export type ValidateFn<I = unknown, O = unknown> =
	| ((context: ValidateContext<I, O>) => ValidateResult)
	| ((context: ValidateContext<I, O>) => void);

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

const PROMPT_PLACEHOLDER_PATTERN =
	/(?<!\{)\{\{\s*([\p{L}\p{N}_][\p{L}\p{N}_.-]*)\s*\}\}(?!\})/gu;

/** Extract unique `{{variable}}` placeholder names from a template in appearance
 * order. Supports Unicode identifiers while ignoring malformed `{{{triple}}}`
 * braces and JSON object snippets containing inner whitespace. */
export function extractPromptPlaceholders(template: string): string[] {
	const seen = new Set<string>();
	const keys: string[] = [];
	for (const match of template.matchAll(PROMPT_PLACEHOLDER_PATTERN)) {
		const key = match[1];
		if (key !== undefined && !seen.has(key)) {
			seen.add(key);
			keys.push(key);
		}
	}
	return keys;
}

/** Extract `{{variable}}` placeholder names from a template in appearance order. */
export function collectPromptVariables(template: string): string[] {
	return extractPromptPlaceholders(template);
}

type PromptVarKey<Template extends string> = [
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

type MissingPromptVarKeys<I, Template extends string> = [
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

/** Prompt bundle: template + its variable selectors in ONE declaration.
 * `ExtractVariableNames<Template>` checks placeholder keys at compile time
 * when `Template` is inferred as a string literal; placeholders matching
 * keys on `I` may omit `vars` and pass straight through from `input`. */
export function definePrompt<
	const Template extends string,
	I = unknown,
>(config: {
	template: Template;
	vars: [ExtractVariableNames<Template>] extends [never]
		? Record<string, (input: I) => unknown>
		: Record<ExtractVariableNames<Template>, (input: I) => unknown>;
}): PromptBundle<I, Template>;
export function definePrompt<
	I = unknown,
	const Template extends string = string,
>(config: {
	template: [MissingPromptVarKeys<I, Template>] extends [never]
		? Template
		: never;
	vars?: Partial<Record<PromptVarKey<Template>, (input: I) => unknown>>;
}): PromptBundle<I, Template>;
export function definePrompt<
	I = unknown,
	const Template extends string = string,
>(config: {
	template: Template;
	vars: Record<MissingPromptVarKeys<I, Template>, (input: I) => unknown> &
		Partial<Record<PromptVarKey<Template>, (input: I) => unknown>>;
}): PromptBundle<I, Template>;
export function definePrompt<
	I = unknown,
	const Template extends string = string,
>(config: {
	template: Template;
	vars?: Partial<Record<string, (input: I) => unknown>>;
}): PromptBundle<I, Template> {
	const requiredKeys = Object.freeze(collectPromptVariables(config.template));
	const explicitVars: Record<string, (input: I) => unknown> = {};
	for (const [key, select] of Object.entries(config.vars ?? {})) {
		if (typeof select === "function") explicitVars[key] = select;
	}
	const declaredVarKeys = Object.freeze(Object.keys(explicitVars));
	const varKeys = new Set([...requiredKeys, ...declaredVarKeys]);
	const compiled = createPrompt({
		template: config.template,
		variables: Object.fromEntries(
			[...varKeys].map((key) => [key, ""]),
		) as never,
	}) as (
		vars?: Partial<Record<PromptVarKey<Template>, AllowedVariableValue>>,
	) => string;
	return {
		template: compiled,
		vars: explicitVars,
		source: config.template,
		requiredKeys,
		declaredVarKeys,
		build: (input: I) => {
			const renderedVars: Record<string, string> = {};
			for (const key of requiredKeys) {
				const select = explicitVars[key];
				const value = select
					? select(input)
					: isRecord(input)
						? input[key]
						: undefined;
				renderedVars[key] = JSON.stringify(value);
			}
			for (const [key, select] of Object.entries(explicitVars)) {
				if (!(key in renderedVars)) {
					renderedVars[key] = JSON.stringify(select(input));
				}
			}
			return compiled(
				renderedVars as Partial<
					Record<PromptVarKey<Template>, AllowedVariableValue>
				>,
			);
		},
	};
}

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

function isAgentInstance(value: unknown): value is Agent {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as { generateText?: unknown }).generateText === "function"
	);
}

function normalizePromptSpec<I>(
	prompt: InferenceSpec<I, unknown>["prompt"],
): PromptSpec<I> {
	if (prompt === undefined) {
		return (input: I) =>
			typeof input === "string" ? input : JSON.stringify(input);
	}
	if (typeof prompt === "function") return prompt;
	if (isRecord(prompt) && typeof prompt.template === "string") {
		const rawVars = isRecord(prompt.vars)
			? (prompt.vars as Record<string, (input: I) => unknown>)
			: undefined;
		return definePrompt<I>({
			template: prompt.template,
			...(rawVars !== undefined ? { vars: rawVars } : {}),
		} as never);
	}
	return prompt as PromptSpec<I>;
}

function renderPrompt<I>(spec: PromptSpec<I>): (input: I) => string {
	if (typeof spec === "function") return spec;
	if ("build" in spec && typeof spec.build === "function") {
		return spec.build;
	}
	return (input) => {
		const vars: Record<string, string> = {};
		for (const key of spec.requiredKeys) {
			const select = spec.vars[key];
			const value = select
				? select(input)
				: isRecord(input)
					? input[key]
					: undefined;
			vars[key] = JSON.stringify(value);
		}
		for (const [key, select] of Object.entries(spec.vars)) {
			if (!(key in vars)) {
				vars[key] = JSON.stringify(select(input));
			}
		}
		return spec.template(vars);
	};
}

const REPAIR_RAW_OUTPUT_CAP = 8 * 1024;
const REPAIR_ISSUES_CHAR_BUDGET = 32 * 1024;

/** Single-token Unicode identifier shape (letters, numbers, `_`, `.`, `:`, `-`). */
const UNICODE_TOKEN_SHAPE = /^[\p{L}\p{N}_.:-]+$/u;
const UNICODE_MARKER_SHAPE = /^[\p{L}\p{N}_-]+$/u;
const MARKER_VALUE_LENGTH_CAP = 32;
const MARKER_VOCABULARY_CAP = 12;
const ID_VALUE_LENGTH_CAP = 96;

const STRIPPED_SCHEMA_META_KEYS = new Set([
	"contentMediaType",
	"contentEncoding",
	"x-content",
	"x-prompted-enum",
	ALLOWED_FIELD_META_KEY,
]);

const SCHEMA_MAP_CONTAINER_KEYS = new Set([
	"properties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"patternProperties",
]);

/** Recursively strip UI/annotation-only keywords (`contentMediaType`,
 * `contentEncoding`, `x-content`, `x-prompted-enum`, `x-allowed-set`, and
 * `format: "uri-reference"` / content-annotated `format: "uri"`) before sending
 * a JSON Schema to strict structured-output LLM providers. */
export function sanitizeProviderJsonSchema(
	node: unknown,
	insideMapContainer = false,
): unknown {
	if (Array.isArray(node)) {
		return node.map((entry) => sanitizeProviderJsonSchema(entry, false));
	}
	if (!node || typeof node !== "object") return node;
	const record = node as Record<string, unknown>;
	const hasContentAnnotation =
		!insideMapContainer &&
		("contentMediaType" in record || "x-content" in record);
	const sanitized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (!insideMapContainer) {
			if (STRIPPED_SCHEMA_META_KEYS.has(key)) continue;
			if (
				key === "format" &&
				(value === "uri-reference" || (value === "uri" && hasContentAnnotation))
			) {
				continue;
			}
		}
		sanitized[key] = sanitizeProviderJsonSchema(
			value,
			!insideMapContainer && SCHEMA_MAP_CONTAINER_KEYS.has(key),
		);
	}
	return sanitized;
}

function buildProviderOutputSchema(schemaWithValidators: z.ZodType<unknown>) {
	try {
		const rawJsonSchema = zodSchema(schemaWithValidators).jsonSchema;
		const cleanJsonSchema = sanitizeProviderJsonSchema(rawJsonSchema);
		return jsonSchema(cleanJsonSchema as Parameters<typeof jsonSchema>[0]);
	} catch {
		return schemaWithValidators;
	}
}

interface RepairIssue {
	code: string;
	path: string;
	message: string;
	allowedValues?: readonly string[];
}

interface RepairSchemaContext {
	rawOutputSpec?: unknown;
	resolvedSchema?: z.ZodType<unknown>;
	rawAllowedSets?: Record<string, string[]>;
}

interface GenerationResultLike {
	output?: unknown;
	text?: unknown;
	usage?: unknown;
	totalUsage?: unknown;
	response?: unknown;
	providerMetadata?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** Sum numeric usage leaves (tokens AND provider raw cost), preserve metadata. */
function sumUsageValues(left: unknown, right: unknown): unknown {
	const leftNumber = finiteNumber(left);
	const rightNumber = finiteNumber(right);
	if (leftNumber || rightNumber) {
		return (leftNumber ? left : 0) + (rightNumber ? right : 0);
	}
	if (isRecord(left) || isRecord(right)) {
		const leftRecord = isRecord(left) ? left : {};
		const rightRecord = isRecord(right) ? right : {};
		const keys = new Set([
			...Object.keys(leftRecord),
			...Object.keys(rightRecord),
		]);
		return Object.fromEntries(
			[...keys].map((key) => [
				key,
				sumUsageValues(leftRecord[key], rightRecord[key]),
			]),
		);
	}
	return right === undefined ? left : right;
}

function sumRoundUsages(usages: unknown[]): unknown {
	const present = usages.filter((usage) => usage !== undefined);
	if (present.length === 0) return undefined;
	return present.slice(1).reduce(sumUsageValues, present[0]);
}

function stringifyRawOutput(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value === undefined) return undefined;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

function rawOutputOfResult(result: GenerationResultLike): string | undefined {
	return typeof result.text === "string" && result.text.length > 0
		? result.text
		: stringifyRawOutput(result.output);
}

function rawOutputOfError(error: unknown): string | undefined {
	return isRecord(error) && typeof error.text === "string"
		? error.text
		: undefined;
}

function extractIssueAllowedValues(
	shape: Record<string, unknown>,
): string[] | undefined {
	if (Array.isArray(shape.values) && shape.values.length > 0) {
		return shape.values.map(String);
	}
	if (Array.isArray(shape.errors)) {
		const collected: string[] = [];
		for (const branch of shape.errors) {
			if (!Array.isArray(branch)) continue;
			for (const sub of branch) {
				if (isRecord(sub) && Array.isArray(sub.values)) {
					for (const val of sub.values) collected.push(String(val));
				}
			}
		}
		if (collected.length > 0) return [...new Set(collected)];
	}
	return undefined;
}

function repairIssuesOf(
	error: unknown,
	errorClass: "schema_validation" | "parse",
	fallbackMessage: string,
): RepairIssue[] {
	let current = error;
	for (let depth = 0; depth < 8 && isRecord(current); depth += 1) {
		if (Array.isArray(current.issues)) {
			return current.issues.map((issue) => {
				const shape = isRecord(issue) ? issue : {};
				const allowedValues = extractIssueAllowedValues(shape);
				return {
					code: typeof shape.code === "string" ? shape.code : errorClass,
					path:
						Array.isArray(shape.path) && shape.path.length > 0
							? shape.path.map(String).join(".")
							: "$",
					message: String(shape.message ?? fallbackMessage),
					...(allowedValues ? { allowedValues } : {}),
				};
			});
		}
		current = current.cause;
	}
	return [{ code: errorClass, path: "$", message: fallbackMessage }];
}

/** Resolve an issue path like "decisions.98.mergeInto" to its array entry. */
function arrayEntryOfPath(
	root: unknown,
	path: string,
):
	| {
			entries: unknown[];
			arrayPath: string[];
			index: number;
			field: string;
	  }
	| undefined {
	const segments = path.split(".");
	let current: unknown = root;
	let found:
		| { entries: unknown[]; arrayPath: string[]; index: number }
		| undefined;
	for (const [segIdx, segment] of segments.entries()) {
		if (Array.isArray(current) && /^\d+$/.test(segment)) {
			found = {
				entries: current,
				arrayPath: segments.slice(0, segIdx),
				index: Number(segment),
			};
			current = current[Number(segment)];
			continue;
		}
		if (!isRecord(current)) return undefined;
		current = current[segment];
	}
	const field = segments[segments.length - 1] ?? "";
	if (!found || /^\d+$/.test(field)) return undefined;
	return { ...found, field };
}

function resolveArrayItemSchemaNode(
	rootJsonSchema: Record<string, unknown> | undefined,
	arrayPath: readonly string[],
): Record<string, unknown> | undefined {
	if (!rootJsonSchema) return undefined;
	let current: Record<string, unknown> | undefined = rootJsonSchema;
	for (const segment of arrayPath) {
		if (!current) return undefined;
		const props: Record<string, unknown> | undefined = isRecord(
			current.properties,
		)
			? current.properties
			: undefined;
		const next: unknown = props?.[segment];
		if (!isRecord(next)) return undefined;
		current = next;
	}
	if (!current) return undefined;
	return isRecord(current.items) ? current.items : undefined;
}

function closedEnumValuesOfSchemaProp(
	prop: Record<string, unknown>,
): string[] | undefined {
	if (Array.isArray(prop.enum) && prop.enum.length > 0) {
		return prop.enum.map(String);
	}
	if (Array.isArray(prop.anyOf) && prop.anyOf.length > 0) {
		const consts = prop.anyOf.flatMap((branch) =>
			isRecord(branch) && typeof branch.const === "string"
				? [branch.const]
				: [],
		);
		if (consts.length === prop.anyOf.length) return consts;
	}
	return undefined;
}

function resolveAllowedFieldAtPath(
	templateSchema: unknown,
	path: string,
): string | undefined {
	if (!templateSchema || typeof templateSchema !== "object") return undefined;
	const unwrappedRoot = isWithCompleteness(templateSchema)
		? templateSchema.schema
		: templateSchema;
	const segments = path === "$" ? [] : path.split(".");
	let current: unknown = unwrappedRoot;
	for (const segment of segments) {
		if (!current || typeof current !== "object") return undefined;
		while (
			current instanceof z.ZodOptional ||
			current instanceof z.ZodNullable ||
			current instanceof z.ZodDefault ||
			current instanceof z.ZodReadonly
		) {
			current = current.unwrap();
		}
		if (/^\d+$/.test(segment)) {
			if (current instanceof z.ZodArray) {
				current = current.element;
				continue;
			}
			return undefined;
		}
		if (current instanceof z.ZodObject) {
			current = (current.shape as Record<string, unknown>)[segment];
			continue;
		}
		return undefined;
	}
	if (!current || typeof current !== "object") return undefined;
	while (
		current instanceof z.ZodOptional ||
		current instanceof z.ZodNullable ||
		current instanceof z.ZodDefault ||
		current instanceof z.ZodReadonly
	) {
		current = current.unwrap();
	}
	const meta = z.core.globalRegistry.get(current as z.ZodType);
	const marker = meta?.[ALLOWED_FIELD_META_KEY];
	return typeof marker === "string" ? marker : undefined;
}

/**
 * Identify the array's closed-vocabulary discriminator field structurally from
 * the item JSON Schema (enum / literal union) or low-cardinality Unicode token
 * statistics, without any language-specific field-name dictionary.
 */
function discriminatorFieldOf(
	entries: Record<string, unknown>[],
	exclude: Set<string>,
	itemSchema: Record<string, unknown> | undefined,
): { field: string; schemaValues?: string[] } | undefined {
	const schemaProps = isRecord(itemSchema?.properties)
		? (itemSchema.properties as Record<string, unknown>)
		: undefined;
	if (schemaProps) {
		const enumCandidates: Array<{
			field: string;
			schemaValues: string[];
			prompted: boolean;
		}> = [];
		for (const [key, rawProp] of Object.entries(schemaProps)) {
			if (exclude.has(key) || !isRecord(rawProp)) continue;
			const enumVals = closedEnumValuesOfSchemaProp(rawProp);
			if (
				enumVals &&
				enumVals.length >= 2 &&
				enumVals.length <= MARKER_VOCABULARY_CAP &&
				enumVals.every(
					(val) =>
						UNICODE_MARKER_SHAPE.test(val) &&
						val.length <= MARKER_VALUE_LENGTH_CAP,
				)
			) {
				enumCandidates.push({
					field: key,
					schemaValues: enumVals,
					prompted: typeof rawProp["x-prompted-enum"] === "string",
				});
			}
		}
		const best = enumCandidates.find((c) => c.prompted) ?? enumCandidates[0];
		if (best) {
			return { field: best.field, schemaValues: best.schemaValues };
		}
	}

	const stats = new Map<
		string,
		{ count: number; values: Set<string>; shaped: boolean }
	>();
	for (const entry of entries) {
		for (const [key, value] of Object.entries(entry)) {
			if (exclude.has(key) || typeof value !== "string") continue;
			const stat = stats.get(key) ?? {
				count: 0,
				values: new Set<string>(),
				shaped: true,
			};
			stat.count += 1;
			stat.values.add(value);
			if (
				!UNICODE_MARKER_SHAPE.test(value) ||
				value.length > MARKER_VALUE_LENGTH_CAP
			) {
				stat.shaped = false;
			}
			stats.set(key, stat);
		}
	}
	const candidate = [...stats.entries()].find(
		([, stat]) =>
			stat.shaped &&
			stat.values.size <= MARKER_VOCABULARY_CAP &&
			stat.count >= Math.ceil(entries.length / 2),
	)?.[0];
	return candidate ? { field: candidate } : undefined;
}

/**
 * Identify the array's unique node-ID field structurally (single-token Unicode
 * strings unique across entries, excluding closed enums and the failing field).
 */
function uniqueKeyFieldOf(
	entries: Record<string, unknown>[],
	exclude: Set<string>,
	rawRefValue: string,
	itemSchema: Record<string, unknown> | undefined,
): string | undefined {
	const schemaProps = isRecord(itemSchema?.properties)
		? (itemSchema.properties as Record<string, unknown>)
		: undefined;
	const candidateKeys = schemaProps
		? Object.keys(schemaProps)
		: [...new Set(entries.flatMap((entry) => Object.keys(entry)))];

	const validKeyFields: string[] = [];
	for (const key of candidateKeys) {
		if (exclude.has(key)) continue;
		const prop = schemaProps?.[key];
		if (isRecord(prop) && typeof prop["x-prompted-enum"] === "string") continue;
		const values: string[] = [];
		let allSingleToken = true;
		for (const entry of entries) {
			const val = entry[key];
			if (
				typeof val !== "string" ||
				val.length === 0 ||
				val.length > ID_VALUE_LENGTH_CAP ||
				!UNICODE_TOKEN_SHAPE.test(val)
			) {
				allSingleToken = false;
				break;
			}
			values.push(val);
		}
		if (!allSingleToken || values.length === 0) continue;
		if (new Set(values).size !== values.length) continue;
		if (values.includes(rawRefValue)) return key;
		validKeyFields.push(key);
	}
	return validKeyFields[0];
}

/**
 * Derive a language-agnostic structural hint for intra-array cross-reference
 * failures (e.g. an entry pointing at a dropped/rejected/non-existent sibling)
 * purely from schema metadata and sibling entry shapes.
 */
function referenceHintOf(
	issue: RepairIssue,
	root: unknown,
	itemSchemaByPath: (
		arrayPath: readonly string[],
	) => Record<string, unknown> | undefined,
): string | undefined {
	const location = arrayEntryOfPath(root, issue.path);
	if (!location) return undefined;
	const rawEntry = location.entries[location.index];
	if (!isRecord(rawEntry)) return undefined;
	const rawRefValue = rawEntry[location.field];
	if (
		typeof rawRefValue !== "string" ||
		rawRefValue.length === 0 ||
		!UNICODE_TOKEN_SHAPE.test(rawRefValue)
	) {
		return undefined;
	}
	const entries = location.entries.filter(isRecord);
	if (entries.length === 0) return undefined;

	const itemSchema = itemSchemaByPath(location.arrayPath);
	const initialExclude = new Set([location.field]);
	for (const key of Object.keys(rawEntry)) {
		if (
			resolveAllowedFieldAtPath(
				itemSchema?.__rawTemplateSchema,
				[...location.arrayPath, String(location.index), key].join("."),
			) !== undefined
		) {
			initialExclude.add(key);
		}
	}
	const disc = discriminatorFieldOf(entries, initialExclude, itemSchema);
	if (!disc) return undefined;
	const markerField = disc.field;

	const keyExclude = new Set([location.field, markerField]);
	const idField = uniqueKeyFieldOf(
		entries,
		keyExclude,
		rawRefValue,
		itemSchema,
	);
	if (!idField) return undefined;

	const markerOf = (entry: Record<string, unknown>): string | undefined => {
		const value = entry[markerField];
		return typeof value === "string" ? value : undefined;
	};

	const selfMarker = markerOf(rawEntry);
	const targetEntry = entries.find((entry) => entry[idField] === rawRefValue);

	// Confirm structurally that `location.field` acts as a sibling reference:
	// either `rawRefValue` matches an entry's unique key, or other sibling variants
	// omit `location.field` while the error message names `rawRefValue`.
	const hasNonReferencingSibling = entries.some(
		(entry) =>
			entry !== rawEntry &&
			(entry[location.field] === undefined || entry[location.field] === null) &&
			markerOf(entry) !== selfMarker,
	);
	const messageTokens: string[] =
		issue.message.match(/[\p{L}\p{N}_.:-]+/gu) ?? [];
	if (
		!targetEntry &&
		!(hasNonReferencingSibling && messageTokens.includes(String(rawRefValue)))
	) {
		return undefined;
	}

	const referencingMarkers = new Set<string>();
	if (selfMarker !== undefined) referencingMarkers.add(selfMarker);
	for (const entry of entries) {
		const refVal = entry[location.field];
		const m = markerOf(entry);
		if (refVal !== undefined && refVal !== null && m !== undefined) {
			referencingMarkers.add(m);
		}
	}

	const rejectedMarker = targetEntry ? markerOf(targetEntry) : undefined;
	const selfId = rawEntry[idField];

	const alternatives = entries.filter((entry) => {
		if (entry[idField] === selfId) return false;
		const m = markerOf(entry);
		if (m === undefined) return false;
		if (referencingMarkers.has(m)) return false;
		if (rejectedMarker !== undefined && m === rejectedMarker) return false;
		return true;
	});

	const validMarkers = [
		...new Set(
			alternatives
				.map(markerOf)
				.filter((val): val is string => val !== undefined),
		),
	];
	const ids = [
		...new Set(
			alternatives
				.map((entry) => entry[idField])
				.filter((value): value is string => typeof value === "string"),
		),
	];

	const lines: string[] = [
		`Requirement: ${location.field} of entry [${location.index}] must reference a valid entry in the same array${validMarkers.length > 0 ? ` (${markerField}=${validMarkers.join("/")})` : ""}.`,
	];
	lines.push(
		targetEntry
			? `Target ${rawRefValue} currently has ${markerField}=${String(rejectedMarker)} (rejected target state).`
			: `Target ${rawRefValue} is absent from the array entries.`,
	);
	lines.push(
		ids.length > 0
			? `Valid targets (${markerField}=${validMarkers.join("/")}): ${ids.join(", ")}.`
			: "No valid targets exist in the array.",
	);
	if (validMarkers.length > 0) {
		lines.push(
			`If no suitable target exists, switch ${markerField} of this entry to ${validMarkers[0]}.`,
		);
		let common: Set<string> | undefined;
		for (const entry of alternatives) {
			const keys = new Set(Object.keys(entry));
			common =
				common === undefined
					? keys
					: new Set([...common].filter((key) => keys.has(key)));
		}
		const missing = [...(common ?? [])].filter(
			(key) =>
				!(key in rawEntry) &&
				key !== idField &&
				key !== markerField &&
				key !== location.field,
		);
		if (missing.length > 0) {
			lines.push(
				`When switching ${markerField}, also populate the retention entry fields: ${missing.join(", ")}.`,
			);
		}
	} else {
		const fallbackSchemaMarker = disc.schemaValues?.find(
			(val) => !referencingMarkers.has(val) && val !== rejectedMarker,
		);
		lines.push(
			fallbackSchemaMarker
				? `If no suitable target exists, switch this entry's marker to a retention marker (${markerField}=${fallbackSchemaMarker}).`
				: "If no suitable target exists, switch this entry's marker to a retention marker.",
		);
	}
	return lines.join("\n");
}

function completenessHintOf(
	root: unknown,
	schemaCtx?: RepairSchemaContext,
): string | undefined {
	if (!schemaCtx || !isWithCompleteness(schemaCtx.rawOutputSpec)) {
		return undefined;
	}
	const expected = schemaCtx.rawAllowedSets?.[schemaCtx.rawOutputSpec.universe];
	if (!expected || expected.length === 0) return undefined;
	let observed: string[];
	try {
		observed = schemaCtx.rawOutputSpec.refs(root as never).map(String);
	} catch {
		return undefined;
	}
	const expectedSet = new Set(expected);
	const counts = new Map<string, number>();
	for (const id of observed) counts.set(id, (counts.get(id) ?? 0) + 1);
	const missing = expected.filter((id) => !counts.has(id));
	const duplicates = [...counts.entries()]
		.filter(([, count]) => count > 1)
		.map(([id]) => id);
	const unknown = [...counts.keys()].filter((id) => !expectedSet.has(id));
	if (missing.length === 0 && duplicates.length === 0 && unknown.length === 0) {
		return undefined;
	}
	const parts: string[] = [
		`Completeness (${schemaCtx.rawOutputSpec.universe}): expected exact 1-to-1 cover of ${expected.length} IDs.`,
	];
	if (missing.length > 0) parts.push(`Missing IDs: ${missing.join(", ")}.`);
	if (duplicates.length > 0) {
		parts.push(`Duplicate IDs: ${duplicates.join(", ")}.`);
	}
	if (unknown.length > 0) parts.push(`Unknown IDs: ${unknown.join(", ")}.`);
	return parts.join(" ");
}

/** Hints keyed by issue identity; unparseable raw output yields schema/allowed hints only. */
function repairHintsOf(
	issues: RepairIssue[],
	rawOutput?: string,
	schemaCtx?: RepairSchemaContext,
): { byIssue: Map<RepairIssue, string>; summaryHint?: string } {
	const byIssue = new Map<RepairIssue, string>();

	let root: unknown;
	let hasParsedRoot = false;
	if (rawOutput !== undefined) {
		try {
			const parsed: unknown = JSON.parse(rawOutput);
			if (isRecord(parsed) || Array.isArray(parsed)) {
				root = parsed;
				hasParsedRoot = true;
			}
		} catch {
			// unparseable raw output (parse error class)
		}
	}

	let cachedJsonSchema: Record<string, unknown> | null | undefined;
	const getRootJsonSchema = (): Record<string, unknown> | undefined => {
		if (cachedJsonSchema !== undefined) return cachedJsonSchema ?? undefined;
		if (!schemaCtx?.resolvedSchema) {
			cachedJsonSchema = null;
			return undefined;
		}
		try {
			const js = z.toJSONSchema(schemaCtx.resolvedSchema);
			cachedJsonSchema = isRecord(js) ? js : null;
		} catch {
			cachedJsonSchema = null;
		}
		return cachedJsonSchema ?? undefined;
	};

	const summaryHint = hasParsedRoot
		? completenessHintOf(root, schemaCtx)
		: undefined;

	for (const issue of issues) {
		const hintLines: string[] = [];

		// 1. Structural allowedField / closed literal union hints from schema metadata:
		const allowedSetName = resolveAllowedFieldAtPath(
			schemaCtx?.rawOutputSpec,
			issue.path,
		);
		const allowedSetValues = allowedSetName
			? schemaCtx?.rawAllowedSets?.[allowedSetName]
			: undefined;
		if (allowedSetValues && allowedSetValues.length > 0) {
			hintLines.push(
				`Allowed values for ${allowedSetName}: ${allowedSetValues.join(", ")}.`,
			);
		} else if (
			issue.allowedValues &&
			issue.allowedValues.length > 0 &&
			issue.code === "invalid_union"
		) {
			hintLines.push(`Allowed options: ${issue.allowedValues.join(", ")}.`);
		}

		// 2. Structural intra-array reference target hints:
		if (hasParsedRoot) {
			const refHint = referenceHintOf(issue, root, (arrayPath) => {
				const node = resolveArrayItemSchemaNode(getRootJsonSchema(), arrayPath);
				return node
					? { ...node, __rawTemplateSchema: schemaCtx?.rawOutputSpec }
					: schemaCtx?.rawOutputSpec
						? { __rawTemplateSchema: schemaCtx.rawOutputSpec }
						: undefined;
			});
			if (refHint !== undefined) hintLines.push(refHint);
		}

		if (hintLines.length > 0) {
			byIssue.set(issue, hintLines.join("\n"));
		}
	}
	return { byIssue, ...(summaryHint ? { summaryHint } : {}) };
}

function repairFeedback(input: {
	errorClass: "schema_validation" | "parse";
	issues: RepairIssue[];
	rawOutput?: string;
	schemaCtx?: RepairSchemaContext;
}): string {
	const counts = new Map<string, number>();
	for (const issue of input.issues) {
		counts.set(issue.code, (counts.get(issue.code) ?? 0) + 1);
	}
	const { byIssue: hints, summaryHint } = repairHintsOf(
		input.issues,
		input.rawOutput,
		input.schemaCtx,
	);
	// Identical hint lines across multiple issues are emitted once to prevent prompt bloat.
	const seenHintLines = new Set<string>();
	const renderedGroups: string[] = [];
	let usedChars = 0;
	let omittedIssues = 0;

	for (const [code, count] of counts.entries()) {
		const codeIssues = input.issues.filter((issue) => issue.code === code);
		const renderedLines: string[] = [];
		for (const issue of codeIssues) {
			const base = `  - ${issue.path}: ${issue.message}`;
			const hint = hints.get(issue);
			let formatted = base;
			if (hint !== undefined) {
				const fresh = hint
					.split("\n")
					.filter((line) => {
						if (seenHintLines.has(line)) return false;
						seenHintLines.add(line);
						return true;
					})
					.join("\n    ");
				if (fresh) formatted = `${base}\n    → ${fresh}`;
			}
			if (
				usedChars + formatted.length > REPAIR_ISSUES_CHAR_BUDGET &&
				renderedLines.length > 0
			) {
				omittedIssues += 1;
				continue;
			}
			usedChars += formatted.length + 1;
			renderedLines.push(formatted);
		}
		renderedGroups.push(
			`- ${code} (count: ${count})${renderedLines.length > 0 ? `\n${renderedLines.join("\n")}` : ""}`,
		);
	}
	if (omittedIssues > 0) {
		renderedGroups.push(
			`... (+${omittedIssues} more issues omitted due to prompt character budget)`,
		);
	}
	const issueSection = renderedGroups.join("\n");
	const summaryLine = summaryHint ? `\n${summaryHint}` : "";
	const raw = input.rawOutput ?? "<raw output unavailable>";
	const truncated = raw.length > REPAIR_RAW_OUTPUT_CAP;
	const rawCapped = raw.slice(0, REPAIR_RAW_OUTPUT_CAP);
	return `\n\n## Repair feedback\nPrevious output was rejected by the validator (${input.errorClass}). Return the CORRECTED FULL object, not a patch or explanation.\nFix ONLY the listed validation errors with minimal edits: keep every other entry and field byte-for-byte identical to the previous output; do not rewrite them.\nValidation issues: total ${input.issues.length} (grouped by code):${summaryLine}\n${issueSection}\n\nRaw previous output${truncated ? ` (truncated to ${REPAIR_RAW_OUTPUT_CAP} chars)` : ""}:\n<previous_output>\n${rawCapped}\n</previous_output>`;
}

function normalizeValidateIssues(
	result: ValidateResult,
	output: unknown,
): Array<{
	code: "custom";
	path?: (string | number)[];
	message: string;
	input: unknown;
}> {
	if (result === undefined || result === true) return [];
	if (result === false) {
		return [{ code: "custom", message: "Validation failed", input: output }];
	}
	if (typeof result === "string") {
		return [{ code: "custom", message: result, input: output }];
	}
	if (Array.isArray(result)) {
		return result.map((issue) => ({
			code: "custom" as const,
			...(issue.path ? { path: issue.path } : {}),
			message: String(issue.message),
			input: output,
		}));
	}
	if (
		isRecord(result) &&
		"message" in result &&
		typeof result.message === "string"
	) {
		const issue = result as unknown as ValidateIssue;
		return [
			{
				code: "custom",
				...(issue.path ? { path: issue.path } : {}),
				message: issue.message,
				input: output,
			},
		];
	}
	if (isRecord(result)) {
		const ok =
			"valid" in result
				? result.valid
				: "pass" in result
					? result.pass
					: "ok" in result
						? result.ok
						: true;
		const issues = Array.isArray(result.issues)
			? (result.issues as ValidateIssue[])
			: [];
		if (ok && issues.length === 0) return [];
		if (issues.length > 0) {
			return issues.map((issue) => ({
				code: "custom" as const,
				...(issue.path ? { path: issue.path } : {}),
				message: String(issue.message),
				input: output,
			}));
		}
		return [{ code: "custom", message: "Validation failed", input: output }];
	}
	return [];
}

function buildValidateValidator<I, O>(
	validate: ValidateFn<I, O>,
): ResolveValidator<O> {
	const validator: ResolveValidator<O> = (resolveCtx) =>
		z.check((payload) => {
			const output = payload.value as O;
			const result = validate({
				output,
				input: resolveCtx.input as I,
				valuesOf: resolveCtx.valuesOf,
				allowed: resolveCtx.allowed,
			});
			for (const issue of normalizeValidateIssues(
				result as ValidateResult,
				output,
			)) {
				payload.issues.push(issue);
			}
		}) as ResolveValidator<O> extends (ctx: ResolveContext) => infer R
			? R
			: never;
	(validator as { meta?: unknown }).meta = { kind: "validate" };
	return validator;
}

function isUIMessage(value: unknown): value is UIMessage {
	return isRecord(value) && Array.isArray(value.parts);
}

function historyToModelMessages(history: UIMessage[]): ModelMessage[] {
	return history.map((message) => {
		const text = message.parts
			.flatMap((part) =>
				part.type === "text" && typeof part.text === "string"
					? [part.text]
					: [],
			)
			.join("\n");
		const role =
			message.role === "assistant" || message.role === "system"
				? message.role
				: "user";
		return { role, content: text };
	});
}

export interface PreparedInferenceExecution<I = unknown, O = unknown> {
	input: I;
	schema: z.ZodType<O>;
	rawAllowedSets: Record<string, string[]> | undefined;
	fullPrompt: string;
}

const preparedInferenceRegistry = new WeakMap<
	object,
	(
		rawInput: unknown,
		promptOverride?: string,
	) => Promise<PreparedInferenceExecution>
>();

async function resolveInferenceExecution<I, O>(
	spec: Pick<
		InferenceSpec<I, O>,
		"input" | "prepare" | "allowedSets" | "output"
	>,
	promptFn: (input: I) => string,
	validators: Array<ResolveValidator<O>>,
	rawInput: I,
	promptOverride?: string,
): Promise<PreparedInferenceExecution<I, O>> {
	const parsedInput = spec.input ? spec.input.parse(rawInput) : rawInput;
	const input = (
		spec.prepare ? await spec.prepare(parsedInput) : parsedInput
	) as I;
	const rawAllowedSets: Record<string, string[]> | undefined = spec.allowedSets
		? Object.fromEntries(
				Object.entries(spec.allowedSets).map(([key, select]) => {
					const values = select(input);
					if (values.length === 0) {
						throw new Error(`Allowed set "${key}" is empty`);
					}
					return [key, values.map(String)] as const;
				}),
			)
		: undefined;
	const allowed = rawAllowedSets
		? Object.fromEntries(
				Object.entries(rawAllowedSets).map(([key, values]) => [
					key,
					z.enum(values),
				]),
			)
		: undefined;
	const rawOutput = spec.output as unknown;
	const schema = (() => {
		if (isWithCompleteness(rawOutput)) {
			const resolved = resolveAllowedSets(rawOutput.schema, allowed ?? {});
			const values = allowed
				? allowedValuesOf(allowed[rawOutput.universe])
				: [];
			return resolved.check(
				exactlyCovers(rawOutput.refs as never, () => values),
			);
		}
		if (typeof rawOutput === "function") {
			return allowed
				? (
						rawOutput as (allowed: {
							input: I;
							allowed: AllowedEnumMap;
						}) => z.ZodType<O>
					)({ input, allowed: allowed as never })
				: (rawOutput as (input: I) => z.ZodType<O>)(input);
		}
		return allowed
			? resolveAllowedSets(rawOutput as z.ZodType<O>, allowed)
			: (rawOutput as z.ZodType<O>);
	})() as z.ZodType<O>;
	const resolveCtx: ResolveContext = {
		valuesOf: (name) => (allowed?.[name] ? allowedValuesOf(allowed[name]) : []),
		allowed: allowed ?? {},
		input,
	};
	const schemaWithValidators = validators.reduce(
		(current, validator) => current.check(validator(resolveCtx)),
		schema,
	);
	const promptBody = promptOverride ?? promptFn(input);
	const allowedValues =
		allowed && Object.keys(allowed).length > 0
			? Object.fromEntries(
					Object.entries(allowed).map(([key, enumSchema]) => {
						const json = z.toJSONSchema(enumSchema);
						return [
							key,
							Array.isArray(json.enum) ? json.enum.map(String) : [],
						] as const;
					}),
				)
			: undefined;
	const allowedSection = allowedValues
		? `\n\nAllowed values (allowed set):\n${Object.entries(allowedValues)
				.map(([key, values]) => `${key}: ${values.join(", ")}`)
				.join("\n")}`
		: "";
	const fullPrompt =
		promptBody +
		(spec.input
			? `\n\nInput data format:\n${renderSchemaFormat(spec.input)}`
			: "") +
		renderPromptedEnums(collectPromptedEnums(spec.input ?? undefined, schema)) +
		allowedSection;
	return {
		input,
		schema: schemaWithValidators,
		rawAllowedSets,
		fullPrompt,
	};
}

/** Resolve schema (with allowedSets/withCompleteness/validators) and full prompt for an inference without executing the LLM. */
export async function prepareInferenceContract<I, O>(
	inference: InferenceDefinition<I, O>,
	rawInput: I,
): Promise<PreparedInferenceExecution<I, O>> {
	const registered = preparedInferenceRegistry.get(inference);
	if (registered) {
		return (await registered(rawInput)) as PreparedInferenceExecution<I, O>;
	}
	return resolveInferenceExecution(
		{
			input: inference.input,
			allowedSets: inference.allowedSets,
			output: inference.output,
		},
		inference.prompt,
		inference.validators ?? [],
		rawInput,
	);
}

type DeclarativeInferenceBase<I, O, Template extends string = string> = {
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

type DeclarativeInferenceConfig<
	I,
	O,
	Template extends string = string,
> = DeclarativeInferenceBase<I, O, Template> & {
	agent?: PlatformAgentConfig | DefinedAgent | Agent;
	model?: string | object;
};

function resolveRawOutput<I, O>(spec: {
	output?: InferenceOutputSpec<I, O>;
	schema?: InferenceOutputSpec<I, O>;
}): InferenceOutputSpec<I, O> {
	const resolved = spec.output ?? spec.schema;
	if (resolved === undefined) {
		throw new Error("defineInference requires output (or schema)");
	}
	return resolved;
}

function resolveRawAgent(spec: {
	id?: string;
	agent?: PlatformAgentConfig | DefinedAgent | Agent;
	model?: AgentModelValue | object;
}): PlatformAgentConfig | DefinedAgent | Agent {
	if (spec.agent !== undefined) return spec.agent;
	if (spec.model !== undefined) {
		return defineAgent({
			name: spec.id ?? "inference",
			instructions: "",
			model: spec.model,
		});
	}
	throw new Error("defineInference requires agent (or model)");
}

function mergeInferenceOverrides<I, O>(
	base: InferenceSpec<I, O>,
	overrides: Partial<InferenceSpec<I, O>> & {
		schema?: InferenceOutputSpec<I, O>;
	},
): InferenceSpec<I, O> {
	const callOptions = mergeOptionalDeepRecord(
		base.callOptions,
		overrides.callOptions,
		"callOptions" in overrides,
	);
	const { callOptions: _prevCallOptions, ...rest } = {
		...base,
		...overrides,
		output: overrides.output ?? overrides.schema ?? base.output,
	};
	return {
		...rest,
		...(callOptions !== undefined ? { callOptions } : {}),
	};
}

function createDeclaredInference<I, O>(
	rawSpec: InferenceSpec<I, O>,
): DeclaredInference<I, O> {
	const normalizedPrompt = normalizePromptSpec(rawSpec.prompt);
	const resolvedOutput = resolveRawOutput(rawSpec);
	const resolvedAgent = resolveRawAgent(rawSpec);
	const effectiveRepair =
		rawSpec.repair ??
		(rawSpec.maxRounds !== undefined
			? { maxRounds: rawSpec.maxRounds }
			: undefined);
	const baseSpec: InferenceSpec<I, O> = {
		...rawSpec,
		agent: resolvedAgent,
		prompt: normalizedPrompt,
		output: resolvedOutput,
		...(effectiveRepair ? { repair: effectiveRepair } : {}),
	};
	const withFn = (
		overrides: Partial<InferenceSpec<I, O>>,
	): DeclaredInference<I, O> =>
		createDeclaredInference(mergeInferenceOverrides(baseSpec, overrides));
	return {
		...(baseSpec.id !== undefined ? { id: baseSpec.id } : {}),
		agent: resolvedAgent,
		prompt: normalizedPrompt,
		...(baseSpec.messages !== undefined ? { messages: baseSpec.messages } : {}),
		...(baseSpec.input !== undefined ? { input: baseSpec.input } : {}),
		...(baseSpec.prepare !== undefined ? { prepare: baseSpec.prepare } : {}),
		...(baseSpec.allowedSets !== undefined
			? { allowedSets: baseSpec.allowedSets }
			: {}),
		output: resolvedOutput,
		...(baseSpec.validators !== undefined
			? { validators: baseSpec.validators }
			: {}),
		...(baseSpec.validate !== undefined ? { validate: baseSpec.validate } : {}),
		...(baseSpec.tools !== undefined ? { tools: baseSpec.tools } : {}),
		...(baseSpec.mcp !== undefined ? { mcp: baseSpec.mcp } : {}),
		...(baseSpec.maxSteps !== undefined ? { maxSteps: baseSpec.maxSteps } : {}),
		...(baseSpec.callOptions !== undefined
			? { callOptions: baseSpec.callOptions }
			: {}),
		...(baseSpec.retry !== undefined ? { retry: baseSpec.retry } : {}),
		...(effectiveRepair !== undefined ? { repair: effectiveRepair } : {}),
		with: withFn,
		withOverrides: withFn,
	};
}

const LOCAL_MEDIA_EXT_RE =
	/\.(?:jpe?g|png|webp|gif|bmp|avif|svg|pdf|mp4|webm|mov|mp3|wav|ogg|m4a|flac)$/i;

async function resolveSingleLocalMediaPayload(
	payload: unknown,
): Promise<unknown> {
	if (payload instanceof URL) {
		if (payload.protocol === "file:") {
			const fsPath = fileURLToPath(payload);
			if (existsSync(fsPath)) {
				return new Uint8Array(await readFile(fsPath));
			}
		}
		return payload;
	}
	if (typeof payload !== "string") {
		return payload;
	}
	const trimmed = payload.trim();
	if (
		trimmed.length === 0 ||
		/^https?:\/\//i.test(trimmed) ||
		/^data:/i.test(trimmed)
	) {
		return payload;
	}
	if (/^file:\/\//i.test(trimmed)) {
		try {
			const fsPath = fileURLToPath(trimmed);
			if (existsSync(fsPath)) {
				return new Uint8Array(await readFile(fsPath));
			}
		} catch {
			return payload;
		}
		return payload;
	}
	if (
		trimmed.length <= 1024 &&
		(trimmed.includes("/") ||
			trimmed.includes("\\") ||
			LOCAL_MEDIA_EXT_RE.test(trimmed))
	) {
		const resolved = path.resolve(trimmed);
		if (existsSync(resolved)) {
			return new Uint8Array(await readFile(resolved));
		}
	}
	return payload;
}

async function resolveLocalMediaPartsInMessages(
	messages: UIMessage[] | ModelMessage[] | undefined,
): Promise<UIMessage[] | ModelMessage[] | undefined> {
	if (!messages || messages.length === 0) return messages;
	let mutated = false;
	const resolvedMessages = await Promise.all(
		messages.map(async (msg) => {
			if (
				!msg ||
				typeof msg !== "object" ||
				msg.role !== "user" ||
				!("content" in msg) ||
				!Array.isArray(msg.content)
			) {
				return msg;
			}
			let msgMutated = false;
			const nextContent = await Promise.all(
				msg.content.map(async (part) => {
					if (!part || typeof part !== "object") return part;
					const rec = part as unknown as Record<string, unknown>;
					if (rec.type === "image" && "image" in rec) {
						const nextImage = await resolveSingleLocalMediaPayload(rec.image);
						if (nextImage !== rec.image) {
							msgMutated = true;
							return { ...rec, image: nextImage };
						}
					} else if (rec.type === "file" && "data" in rec) {
						const nextData = await resolveSingleLocalMediaPayload(rec.data);
						if (nextData !== rec.data) {
							msgMutated = true;
							return { ...rec, data: nextData };
						}
					}
					return part;
				}),
			);
			if (!msgMutated) return msg;
			mutated = true;
			return { ...msg, content: nextContent };
		}),
	);
	return mutated
		? (resolvedMessages as UIMessage[] | ModelMessage[])
		: messages;
}

export function defineInference<I, O>(
	ctx: AgentFactoryContext,
	spec: InferenceSpec<I, O>,
): RunnableInferenceDefinition<I, O>;
export function defineInference<
	I = unknown,
	O = unknown,
	const Template extends string = string,
>(
	spec: DeclarativeInferenceBase<I, O, Template> & { agent: Agent },
): RunnableInferenceDefinition<I, O>;
export function defineInference<
	I = unknown,
	O = unknown,
	const Template extends string = string,
>(
	spec: DeclarativeInferenceBase<I, O, Template> & {
		agent: PlatformAgentConfig | DefinedAgent;
	},
): DeclaredInference<I, O>;
export function defineInference<
	I = unknown,
	O = unknown,
	const Template extends string = string,
>(
	spec: DeclarativeInferenceBase<I, O, Template> & {
		model: AgentModelValue | object;
		agent?: never;
	},
): DeclaredInference<I, O>;
export function defineInference<I, O>(
	spec: InferenceSpec<I, O>,
): RunnableInferenceDefinition<I, O>;
export function defineInference<I, O>(
	ctxOrConfig:
		| AgentFactoryContext
		| DeclarativeInferenceConfig<I, O>
		| InferenceSpec<I, O>,
	maybeSpec?: InferenceSpec<I, O>,
): RunnableInferenceDefinition<I, O> | DeclaredInference<I, O> {
	const rawSpec = (maybeSpec ?? ctxOrConfig) as InferenceSpec<I, O>;
	const ctx = maybeSpec ? (ctxOrConfig as AgentFactoryContext) : undefined;
	const resolvedAgent = resolveRawAgent(rawSpec);
	if (!ctx && !isAgentInstance(resolvedAgent)) {
		return createDeclaredInference(rawSpec);
	}
	const spec: InferenceSpec<I, O> = {
		...rawSpec,
		agent: resolvedAgent,
		output: resolveRawOutput(rawSpec),
	};
	const agent = isAgentInstance(resolvedAgent)
		? resolvedAgent
		: (ctx as AgentFactoryContext).agent(resolvedAgent as PlatformAgentConfig);
	const promptSpec = normalizePromptSpec(spec.prompt);
	const prompt = renderPrompt(promptSpec);
	const effectiveValidators = [
		...(spec.validators ?? []),
		...(spec.validate ? [buildValidateValidator(spec.validate)] : []),
	];
	const maxRepairRounds = spec.repair?.maxRounds ?? spec.maxRounds ?? 2;
	const agentDisablesRetries =
		!isAgentInstance(resolvedAgent) &&
		((resolvedAgent as PlatformAgentConfig).retryPolicy === "none" ||
			(resolvedAgent as PlatformAgentConfig).maxRetries === 0);
	const maxTruncatedRetries =
		spec.retry?.truncated ?? (agentDisablesRetries ? 0 : 1);

	const prepareExecution = (
		rawInput: I,
		promptOverride?: string,
	): Promise<PreparedInferenceExecution<I, O>> =>
		resolveInferenceExecution(
			spec,
			prompt,
			effectiveValidators,
			rawInput,
			promptOverride,
		);

	async function runDetailed(
		rawInput: I,
		options?: InferenceRunOptions,
	): Promise<InferenceResult<O>> {
		const {
			input,
			schema: schemaWithValidators,
			rawAllowedSets,
			fullPrompt,
		} = await prepareExecution(rawInput, options?.promptOverride);
		// Journal resolved allowed-sets explicitly so the run UI renders them
		// directly instead of parsing prompt text.
		if (rawAllowedSets && Object.keys(rawAllowedSets).length > 0) {
			try {
				const scope = currentScope();
				await scope?.journal?.emit?.(scope.runId, "allowed_sets", {
					stage: scope.stage ?? null,
					itemKey: scope.itemKey ?? null,
					stepRowId: scope.stepRowId ?? null,
					sets: rawAllowedSets,
				});
			} catch {
				// best-effort: journaling must never fail inference execution
			}
		}
		const providerOutputSchema = buildProviderOutputSchema(
			schemaWithValidators as z.ZodType<unknown>,
		);
		const roundUsages: unknown[] = [];
		let repairRound = 0;
		let truncatedRound = 0;
		let roundPrompt = fullPrompt;
		let roundMessages: UIMessage[] | ModelMessage[] | undefined;
		if (options?.messages !== undefined) {
			roundMessages = options.messages;
		} else if (spec.messages !== undefined) {
			const builtMessages = spec.messages(input, fullPrompt);
			roundMessages = options?.history
				? [...historyToModelMessages(options.history), ...builtMessages]
				: builtMessages;
		} else if (options?.history !== undefined) {
			roundMessages = [
				...options.history,
				{
					id: "prompt",
					role: "user",
					parts: [{ type: "text", text: fullPrompt }],
				},
			];
		}
		roundMessages = await resolveLocalMediaPartsInMessages(roundMessages);
		const systemExtra =
			options?.system ?? (options?.systemPrompt ? fullPrompt : undefined);
		const agentMeta = (
			agent as unknown as Record<symbol, AqvenAgentMeta | undefined>
		)[AQVEN_AGENT_META_KEY];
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
			agentHasToolsOrSubAgents ||
			Boolean(mergedTools && mergedTools.length > 0);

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
		let latestToolLoopMessages: ModelMessage[] | undefined;
		const guardedPrepareStep: PrepareStep | undefined = toolsOrSubAgentsActive
			? async (stepArgs) => {
					if (
						stepArgs.stepNumber >= 1 &&
						Array.isArray(stepArgs.messages) &&
						stepArgs.messages.length > 0
					) {
						latestToolLoopMessages = [
							...(stepArgs.messages as unknown as ModelMessage[]),
						];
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

		let previousRawOutput: string | undefined;
		let forceFinalSchemaTurn = false;
		for (;;) {
			let result: GenerationResultLike | undefined;
			try {
				if (!forceFinalSchemaTurn) {
					latestToolLoopMessages = undefined;
				}
				result = (await agent.generateText(roundMessages ?? roundPrompt, {
					...spec.callOptions,
					...options?.callOptions,
					...(mergedTools !== undefined && !forceFinalSchemaTurn
						? { tools: mergedTools }
						: {}),
					...(forceFinalSchemaTurn
						? { maxSteps: 1, activeTools: [], toolChoice: "none" }
						: explicitCallMaxSteps !== undefined
							? { maxSteps: explicitCallMaxSteps }
							: {}),
					...(guardedPrepareStep !== undefined && !forceFinalSchemaTurn
						? { prepareStep: guardedPrepareStep }
						: {}),
					...(systemExtra !== undefined ? { system: systemExtra } : {}),
					output: Output.object({ schema: providerOutputSchema as never }),
				} as never)) as GenerationResultLike;
				forceFinalSchemaTurn = false;
				previousRawOutput = rawOutputOfResult(result) ?? previousRawOutput;
				const roundUsage = result.totalUsage ?? result.usage;
				roundUsages.push(roundUsage);
				const output = schemaWithValidators.parse(result.output) as O;
				return {
					output,
					usage:
						repairRound > 0 || truncatedRound > 0
							? sumRoundUsages(roundUsages)
							: roundUsage,
					response: result.response,
					providerMetadata: result.providerMetadata,
				};
			} catch (error) {
				if (result === undefined) {
					const errorUsage = isRecord(error)
						? (error.totalUsage ??
							error.usage ??
							(isRecord(error.metadata) ? error.metadata.usage : undefined))
						: undefined;
					if (errorUsage !== undefined) roundUsages.push(errorUsage);
					previousRawOutput = rawOutputOfError(error) ?? previousRawOutput;
				}
				const classified = classifyError(error);
				// When tools executed across 1+ steps (where responseFormat json_schema
				// is deferred so guided decoding does not suppress <tool_call> tokens)
				// and the model concluded its tool loop in prose/fenced text instead of
				// strict JSON, run one zero-tool structured formatting turn over the
				// accumulated tool conversation without burning a repair round.
				if (
					toolsOrSubAgentsActive &&
					!forceFinalSchemaTurn &&
					latestToolLoopMessages !== undefined &&
					classified.class === "parse"
				) {
					const finalizedHistory: ModelMessage[] = [
						...latestToolLoopMessages,
						...(previousRawOutput && previousRawOutput.trim().length > 0
							? [
									{
										role: "assistant" as const,
										content: previousRawOutput,
									},
								]
							: []),
						{
							role: "user" as const,
							content:
								"Tool execution is complete. Return only the final JSON object strictly matching the required output schema.",
						},
					];
					roundMessages = finalizedHistory;
					forceFinalSchemaTurn = true;
					continue;
				}
				if (classified.class === "truncated") {
					if (truncatedRound >= maxTruncatedRetries) {
						throw error;
					}
					truncatedRound += 1;
					const scope = currentScope();
					if (scope?.journal?.emit) {
						await scope.journal.emit(scope.runId, "llm_retry", {
							class: classified.class,
							retryable: classified.retryable,
							message: classified.message,
							stage: scope.stage,
							itemKey: scope.itemKey,
							stepRowId: scope.stepRowId ?? null,
							attempt: truncatedRound,
							maxRetries: maxTruncatedRetries,
							retryBudget: "bounded",
							details: {
								repair: false,
								round: truncatedRound,
							},
						});
					}
					// Clean retry: keep the exact original prompt/messages without appending repair feedback.
					continue;
				}
				const repairable =
					classified.class === "schema_validation" ||
					classified.class === "parse";
				if (!repairable || repairRound >= maxRepairRounds) {
					// Preserve the original failure after the bounded repair budget.
					throw error;
				}
				repairRound += 1;
				const issues = repairIssuesOf(
					error,
					classified.class,
					classified.message,
				);
				const scope = currentScope();
				if (scope?.journal?.emit) {
					await scope.journal.emit(scope.runId, "llm_retry", {
						class: classified.class,
						retryable: classified.retryable,
						message: classified.message,
						stage: scope.stage,
						itemKey: scope.itemKey,
						stepRowId: scope.stepRowId ?? null,
						details: {
							repair: true,
							round: repairRound,
							issuesCount: issues.length,
							issues,
							issuesTop: issues,
						},
					});
				}
				const feedback = repairFeedback({
					errorClass: classified.class,
					issues,
					rawOutput: previousRawOutput,
					schemaCtx: {
						rawOutputSpec: spec.output,
						resolvedSchema: schemaWithValidators as z.ZodType<unknown>,
						rawAllowedSets,
					},
				});
				if (roundMessages) {
					const usesUIMessages =
						roundMessages.length > 0
							? isUIMessage(roundMessages[0])
							: !spec.messages;
					roundMessages = usesUIMessages
						? [
								...(roundMessages as UIMessage[]),
								{
									id: `repair-${repairRound}`,
									role: "user",
									parts: [{ type: "text", text: feedback }],
								},
							]
						: [
								...(roundMessages as ModelMessage[]),
								{
									role: "user",
									content: feedback,
								},
							];
				} else {
					roundPrompt = fullPrompt + feedback;
				}
			}
		}
	}
	const withFn = (
		overrides: Partial<InferenceSpec<I, O>>,
	): RunnableInferenceDefinition<I, O> => {
		const merged = mergeInferenceOverrides(spec, overrides);
		const effective = {
			...merged,
			...(overrides.agent === undefined ? { agent } : {}),
		};
		return ctx ? defineInference(ctx, effective) : defineInference(effective);
	};
	const definition: RunnableInferenceDefinition<I, O> = {
		...(spec.id !== undefined ? { id: spec.id } : {}),
		agent,
		prompt,
		promptSpec,
		...(spec.messages !== undefined ? { messages: spec.messages } : {}),
		input: spec.input,
		output: spec.output as InferenceDefinition<I, O>["output"],
		...(spec.allowedSets !== undefined
			? { allowedSets: spec.allowedSets }
			: {}),
		...(effectiveValidators.length > 0
			? { validators: effectiveValidators }
			: {}),
		...(spec.tools !== undefined ? { tools: spec.tools } : {}),
		...(spec.mcp !== undefined ? { mcp: spec.mcp } : {}),
		...(spec.maxSteps !== undefined ? { maxSteps: spec.maxSteps } : {}),
		callOptions: spec.callOptions,
		runDetailed,
		run: async (input, options) => (await runDetailed(input, options)).output,
		with: withFn,
		withOverrides: withFn,
	};
	preparedInferenceRegistry.set(definition, (rawInput, promptOverride) =>
		prepareExecution(rawInput as I, promptOverride),
	);
	return definition;
}
