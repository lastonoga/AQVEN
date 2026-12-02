import { classifyError, currentScope } from "@aqven/core";
import type { RetryPolicyName } from "@aqven/core";
import type {
	Agent,
	AgentHooks,
	AgentModelValue,
	AllowedVariableValue,
	ExtractVariableNames,
	InputGuardrail,
	OutputGuardrail,
} from "@voltagent/core";
import { createPrompt } from "@voltagent/core";
import type { ModelMessage, UIMessage } from "ai";
import { Output } from "ai";
import { z } from "zod";
import {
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

/** Agent configuration (created by the runtime factory when declarative). */
export interface PlatformAgentConfig {
	name: string;
	instructions: string;
	/** Model router ID ("provider/model"), LanguageModel, or VoltAgent fallback list. */
	model: AgentModelValue | object;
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
	outputGuardrails?: OutputGuardrail<unknown>[];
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
			const {
				providerOptions: _prevProvider,
				callDefaults: _prevCall,
				hooks: _prevHooks,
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
 *      agent: extractorAgent,
 *      prompt: { template: mentionsPrompt, vars: { object: i => i.object, sources: i => i.sources } },
 *      input: mentionsInputSchema,
 *      allowedSets: { sourceId: (i) => i.sources.map((s) => s.sourceId) },
 *      output: (allowed) => createMentionsOutputSchema(allowed),
 *    })
 *
 * 2) Manual: defineInference(config) with an already-created agent instance.
 */

export interface InferenceRunOptions {
	callOptions?: Record<string, unknown>;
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
	callOptions?: Record<string, unknown>;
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

/** Extract `{{variable}}` placeholder names from a template in appearance order. */
export function collectPromptVariables(template: string): string[] {
	const seen = new Set<string>();
	const keys: string[] = [];
	const pattern = /\{\{([^}]+)\}\}/g;
	for (const match of template.matchAll(pattern)) {
		const key = match[1];
		if (key !== undefined && !seen.has(key)) {
			seen.add(key);
			keys.push(key);
		}
	}
	return keys;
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
	callOptions?: Record<string, unknown>;
	/** Inference-level repair for schema_validation/parse failures (default: 2 rounds). */
	repair?: { maxRounds?: number };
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
const REPAIR_ISSUE_EXAMPLES_CAP = 20;

/**
 * Generic repair hints (owner decision @218 «Усилить repair-prompt»). Battle
 * evidence: matrix 0801 rep 3 d61f0571 — the model repeated the SAME invalid
 * reference word-for-word through both repair rounds (budget exhausted → step
 * error), because the feedback listed the issue but never showed a VALID
 * alternative. Hints are derived structurally from the previous raw output:
 * retention/removal marker words and id-field naming conventions are
 * cross-domain heuristics, NOT domain literals. A spec-level hook was rejected:
 * the failing probe's folder is frozen (sourceHash invariant), so a hook could
 * not be wired into the very case it must fix.
 */
const RETENTION_MARKERS = new Set([
	"keep",
	"kept",
	"retain",
	"retained",
	"active",
	"accept",
	"accepted",
	"valid",
	"include",
	"included",
	"selected",
	"enabled",
	"ok",
	"yes",
	"true",
]);
const REMOVAL_MARKERS = new Set([
	"drop",
	"dropped",
	"discard",
	"discarded",
	"remove",
	"removed",
	"reject",
	"rejected",
	"delete",
	"deleted",
	"exclude",
	"excluded",
	"invalid",
	"disabled",
	"no",
	"false",
]);
/** Issue messages that complain about a reference target (not a missing field). */
const REFERENCE_ISSUE_WORD =
	/target|referenc|unknown|dropped|discard|cycle|point/i;
/** Cross-domain id-field naming: id, camelCase *Id, snake/kebab *_id, key, uuid. */
const ID_FIELD_NAME = /(^id$|Id$|_id$|-id$|^key$|^uuid$)/;
const MARKER_FIELD_NAMES = new Set([
	"action",
	"status",
	"state",
	"kind",
	"type",
	"decision",
	"verdict",
	"mode",
	"disposition",
]);
/** Marker values are short single words — free text (rationale…) never qualifies. */
const MARKER_VALUE_SHAPE = /^[\w-]+$/;
const MARKER_VALUE_LENGTH_CAP = 24;
const MARKER_VOCABULARY_CAP = 8;

interface RepairIssue {
	code: string;
	path: string;
	message: string;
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
				return {
					code: typeof shape.code === "string" ? shape.code : errorClass,
					path:
						Array.isArray(shape.path) && shape.path.length > 0
							? shape.path.map(String).join(".")
							: "$",
					message: String(shape.message ?? fallbackMessage),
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
): { entries: unknown[]; index: number; field: string } | undefined {
	const segments = path.split(".");
	let current: unknown = root;
	let found: { entries: unknown[]; index: number } | undefined;
	for (const segment of segments) {
		if (Array.isArray(current) && /^\d+$/.test(segment)) {
			found = { entries: current, index: Number(segment) };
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

/**
 * The array's discriminator field: a short-word string field with a small
 * vocabulary (action/status/… preferred by name). Free-text and id fields are
 * excluded, so the marker classification below never reads domain content.
 */
function markerFieldOf(
	entries: Record<string, unknown>[],
	exclude: Set<string>,
): string | undefined {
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
				!MARKER_VALUE_SHAPE.test(value) ||
				value.length > MARKER_VALUE_LENGTH_CAP
			) {
				stat.shaped = false;
			}
			stats.set(key, stat);
		}
	}
	const candidates = [...stats.entries()]
		.filter(
			([, stat]) =>
				stat.shaped &&
				stat.values.size <= MARKER_VOCABULARY_CAP &&
				stat.count >= Math.ceil(entries.length / 2),
		)
		.map(([key]) => key);
	return (
		candidates.find((key) => MARKER_FIELD_NAMES.has(key.toLowerCase())) ??
		candidates[0]
	);
}

/**
 * Reformulate ONE reference issue as a requirement with valid alternatives
 * derived from the previous output: the retention-marked entries of the SAME
 * array, the rejected target's current marker, and an explicit fallback —
 * "no suitable target → switch this entry to the retention marker" (plus the
 * fields retention entries carry that this entry lacks, so the switch does not
 * cascade into a new validation issue next round).
 */
function referenceHintOf(
	issue: RepairIssue,
	root: unknown,
): string | undefined {
	if (!REFERENCE_ISSUE_WORD.test(issue.message)) return undefined;
	const location = arrayEntryOfPath(root, issue.path);
	if (!location) return undefined;
	const rawEntry = location.entries[location.index];
	if (!isRecord(rawEntry)) return undefined;
	const entries = location.entries.filter(isRecord);
	if (entries.length === 0) return undefined;
	// id field by naming convention FIRST; the rejected target is a message
	// token equal to an entry's id value. Matching tokens against arbitrary
	// fields is wrong: the reference field itself holds the rejected id as a
	// value (fail-before: "ghost" matched attachTo, naming the entry itself).
	const tokens = issue.message.match(/[\w.-]+/g) ?? [];
	const idNamed = new Set<string>();
	for (const entry of entries) {
		for (const key of Object.keys(entry)) {
			if (ID_FIELD_NAME.test(key)) idNamed.add(key);
		}
	}
	let idField: string | undefined;
	let targetId: string | undefined;
	for (const candidate of idNamed) {
		const hit = tokens.find((token) =>
			entries.some((entry) => entry[candidate] === token),
		);
		if (hit !== undefined) {
			idField = candidate;
			targetId = hit;
			break;
		}
	}
	if (idField === undefined) idField = [...idNamed][0];
	if (idField === undefined) {
		// No id-named field: match tokens against non-reference string values.
		const valueFields = new Map<string, string>();
		for (const entry of entries) {
			for (const [key, value] of Object.entries(entry)) {
				if (typeof value !== "string" || key === location.field) continue;
				if (!valueFields.has(value)) valueFields.set(value, key);
			}
		}
		for (const token of tokens) {
			const field = valueFields.get(token);
			if (field !== undefined) {
				idField = field;
				targetId = token;
				break;
			}
		}
	}
	if (idField === undefined) return undefined;
	if (targetId === undefined) {
		// Validator convention "…: <id>" — name the absent target explicitly.
		const tail = (issue.message.split(": ").pop() ?? "").trim();
		if (/^[\w.-]+$/.test(tail)) targetId = tail;
	}
	const markerField = markerFieldOf(
		entries,
		new Set([idField, location.field]),
	);
	if (markerField === undefined) return undefined;
	const markerOf = (entry: Record<string, unknown>): string | undefined => {
		const value = entry[markerField];
		return typeof value === "string" ? value : undefined;
	};
	const retention = [
		...new Set(
			entries
				.map(markerOf)
				.filter(
					(value): value is string =>
						value !== undefined && RETENTION_MARKERS.has(value.toLowerCase()),
				),
		),
	];
	const targetEntry =
		targetId !== undefined
			? entries.find((entry) => entry[idField] === targetId)
			: undefined;
	const selfId = rawEntry[idField];
	const alternatives = (
		retention.length > 0
			? entries.filter((entry) => {
					const marker = markerOf(entry);
					return (
						marker !== undefined && RETENTION_MARKERS.has(marker.toLowerCase())
					);
				})
			: targetEntry
				? entries.filter((entry) => markerOf(entry) !== markerOf(targetEntry))
				: []
	).filter((entry) => entry[idField] !== selfId);
	const ids = [
		...new Set(
			alternatives
				.map((entry) => entry[idField])
				.filter((value): value is string => typeof value === "string"),
		),
	];
	const lines: string[] = [
		`Requirement: ${location.field} of entry [${location.index}] must reference a valid entry in the same array${retention.length > 0 ? ` (${markerField}=${retention.join("/")})` : ""}.`,
	];
	if (targetId !== undefined) {
		const targetMarker = targetEntry ? markerOf(targetEntry) : undefined;
		lines.push(
			targetEntry
				? `Target ${targetId} currently has ${markerField}=${targetMarker}${REMOVAL_MARKERS.has(String(targetMarker).toLowerCase()) ? " (removal marker)" : ""}.`
				: `Target ${targetId} is absent from the array entries.`,
		);
	}
	lines.push(
		ids.length > 0
			? `Valid targets (${markerField}=${retention.length > 0 ? retention.join("/") : "different from rejected"}): ${ids.join(", ")}.`
			: "No valid targets exist in the array.",
	);
	if (retention.length > 0) {
		lines.push(
			`If no suitable target exists, switch ${markerField} of this entry to ${retention[0]}.`,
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
		lines.push(
			"If no suitable target exists, switch this entry's marker to a retention marker.",
		);
	}
	return lines.join("\n");
}

/** Hints keyed by issue identity; unparseable raw output → no hints (parse class). */
function repairHintsOf(
	issues: RepairIssue[],
	rawOutput?: string,
): Map<RepairIssue, string> {
	const hints = new Map<RepairIssue, string>();
	if (rawOutput === undefined) return hints;
	let root: unknown;
	try {
		root = JSON.parse(rawOutput);
	} catch {
		return hints;
	}
	if (!isRecord(root) && !Array.isArray(root)) return hints;
	for (const issue of issues) {
		const hint = referenceHintOf(issue, root);
		if (hint !== undefined) hints.set(issue, hint);
	}
	return hints;
}

function repairFeedback(input: {
	errorClass: "schema_validation" | "parse";
	issues: RepairIssue[];
	rawOutput?: string;
}): string {
	const counts = new Map<string, number>();
	for (const issue of input.issues) {
		counts.set(issue.code, (counts.get(issue.code) ?? 0) + 1);
	}
	const examples = input.issues.slice(0, REPAIR_ISSUE_EXAMPLES_CAP);
	const hints = repairHintsOf(input.issues, input.rawOutput);
	// Identical hint lines (e.g. the same valid-target list for 20 issues) are
	// emitted once — the model sees the full list without prompt bloat.
	const seenHintLines = new Set<string>();
	const issueSection = [...counts.entries()]
		.map(([code, count]) => {
			const lines = examples
				.filter((issue) => issue.code === code)
				.map((issue) => {
					const base = `  - ${issue.path}: ${issue.message}`;
					const hint = hints.get(issue);
					if (hint === undefined) return base;
					const fresh = hint
						.split("\n")
						.filter((line) => {
							if (seenHintLines.has(line)) return false;
							seenHintLines.add(line);
							return true;
						})
						.join("\n    ");
					return fresh ? `${base}\n    → ${fresh}` : base;
				})
				.join("\n");
			return `- ${code} (count: ${count})${lines ? `\n${lines}` : ""}`;
		})
		.join("\n");
	const raw = input.rawOutput ?? "<raw output unavailable>";
	const truncated = raw.length > REPAIR_RAW_OUTPUT_CAP;
	const rawCapped = raw.slice(0, REPAIR_RAW_OUTPUT_CAP);
	return `\n\n## Repair feedback\nPrevious output was rejected by the validator (${input.errorClass}). Return the CORRECTED FULL object, not a patch or explanation.\nFix ONLY the listed validation errors with minimal edits: keep every other entry and field byte-for-byte identical to the previous output; do not rewrite them.\nValidation issues: total ${input.issues.length}; grouped by code, showing first ${REPAIR_ISSUE_EXAMPLES_CAP} examples.\n${issueSection}\n\nRaw previous output${truncated ? ` (truncated to ${REPAIR_RAW_OUTPUT_CAP} chars)` : ""}:\n<previous_output>\n${rawCapped}\n</previous_output>`;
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
	callOptions?: Record<string, unknown>;
	repair?: { maxRounds?: number };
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
		...(baseSpec.callOptions !== undefined
			? { callOptions: baseSpec.callOptions }
			: {}),
		...(effectiveRepair !== undefined ? { repair: effectiveRepair } : {}),
		with: withFn,
		withOverrides: withFn,
	};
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
		// Журналируем фактически выставленные allowed-сеты вызова — UI рана
		// показывает их явно (а не как часть текста промпта).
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
				// best-effort: журналирование не ломает инференс
			}
		}
		const roundUsages: unknown[] = [];
		let repairRound = 0;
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
		const systemExtra =
			options?.system ?? (options?.systemPrompt ? fullPrompt : undefined);
		let previousRawOutput: string | undefined;
		for (;;) {
			let result: GenerationResultLike | undefined;
			try {
				result = (await agent.generateText(roundMessages ?? roundPrompt, {
					...spec.callOptions,
					...options?.callOptions,
					...(systemExtra !== undefined ? { system: systemExtra } : {}),
					output: Output.object({ schema: schemaWithValidators }),
				} as never)) as GenerationResultLike;
				previousRawOutput = rawOutputOfResult(result) ?? previousRawOutput;
				roundUsages.push(result.totalUsage ?? result.usage);
				const output = schemaWithValidators.parse(result.output) as O;
				return {
					output,
					usage: repairRound > 0 ? sumRoundUsages(roundUsages) : result.usage,
					response: result.response,
					providerMetadata: result.providerMetadata,
				};
			} catch (error) {
				if (result === undefined) {
					const errorUsage = isRecord(error) ? error.usage : undefined;
					if (errorUsage !== undefined) roundUsages.push(errorUsage);
					previousRawOutput = rawOutputOfError(error) ?? previousRawOutput;
				}
				const classified = classifyError(error);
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
							issuesTop: issues.slice(0, REPAIR_ISSUE_EXAMPLES_CAP),
						},
					});
				}
				const feedback = repairFeedback({
					errorClass: classified.class,
					issues,
					rawOutput: previousRawOutput,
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
