import type { Agent, AgentModelValue } from "@voltagent/core";
import { z } from "zod";
import {
	allowedValuesOf,
	isWithCompleteness,
	resolveAllowedSets,
} from "../allowed";
import {
	collectPromptedEnums,
	renderPromptedEnums,
	renderSchemaFormat,
} from "../describe";
import { PatternConfigError, PatternContractError } from "../errors";
import { exactlyCovers } from "../refine";
import type { ResolveContext, ResolveValidator } from "../validators";
import { defineAgent, isRecord, mergeOptionalDeepRecord } from "./agent";
import { normalizePromptSpec } from "./prompt";
import type {
	AllowedEnumMap,
	DeclaredInference,
	DefinedAgent,
	InferenceDefinition,
	InferenceOutputSpec,
	InferenceSpec,
	PlatformAgentConfig,
	PreparedInferenceExecution,
	ValidateFn,
	ValidateIssue,
	ValidateResult,
} from "./types";

const preparedInferenceRegistry = new WeakMap<
	object,
	(
		rawInput: unknown,
		promptOverride?: string,
	) => Promise<PreparedInferenceExecution>
>();

export function registerPreparedInference(
	definition: object,
	prepareFn: (
		rawInput: unknown,
		promptOverride?: string,
	) => Promise<PreparedInferenceExecution>,
): void {
	preparedInferenceRegistry.set(definition, prepareFn);
}

export function resolveRawOutput<I, O>(spec: {
	output?: InferenceOutputSpec<I, O>;
	schema?: InferenceOutputSpec<I, O>;
}): InferenceOutputSpec<I, O> {
	const resolved = spec.output ?? spec.schema;
	if (resolved === undefined) {
		throw new PatternConfigError("defineInference requires output (or schema)");
	}
	return resolved;
}

export function resolveRawAgent(spec: {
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
	throw new PatternConfigError("defineInference requires agent (or model)");
}

export function mergeInferenceOverrides<I, O>(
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

export function createDeclaredInference<I, O>(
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

function normalizeSingleValidateIssue(
	issue: string | ValidateIssue,
	output: unknown,
): {
	code: "custom";
	path?: (string | number)[];
	message: string;
	input: unknown;
} {
	if (typeof issue === "string") {
		return {
			code: "custom",
			message: issue,
			input: output,
		};
	}
	return {
		code: "custom",
		...(issue.path ? { path: issue.path } : {}),
		message: String(issue.message),
		input: output,
	};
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
		return result.map((issue) => normalizeSingleValidateIssue(issue, output));
	}
	if (
		isRecord(result) &&
		"message" in result &&
		typeof result.message === "string"
	) {
		const issue = result as unknown as ValidateIssue;
		return [normalizeSingleValidateIssue(issue, output)];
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
			? (result.issues as Array<string | ValidateIssue>)
			: [];
		if (ok && issues.length === 0) return [];
		if (issues.length > 0) {
			return issues.map((issue) => normalizeSingleValidateIssue(issue, output));
		}
		return [{ code: "custom", message: "Validation failed", input: output }];
	}
	return [];
}

export function buildValidateValidator<I, O>(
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

export async function resolveInferenceExecution<I, O>(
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
						throw new PatternContractError(`Allowed set "${key}" is empty`);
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
