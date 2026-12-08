import {
	type AllowedVariableValue,
	type ExtractVariableNames,
	createPrompt,
} from "@voltagent/core";
import { isRecord } from "./agent";
import type {
	InferenceSpec,
	MissingPromptVarKeys,
	PromptBundle,
	PromptSpec,
	PromptVarKey,
} from "./types";

const PROMPT_PLACEHOLDER_PATTERN =
	/(?<!\{)\{\{\s*([\p{L}\p{N}_][\p{L}\p{N}_.-]*)\s*\}\}(?!\})/gu;

const TRIPLE_BRACE_PATTERN = /\{\{\{[\s\S]*?\}\}\}/g;
const EMPTY_PLACEHOLDER_PATTERN = /(?<!\{)\{\{\s*\}\}(?!\})/g;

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

/** Validate `{{variable}}` placeholder syntax in a prompt template without throwing. */
export function validatePromptTemplateSyntax(template: string): {
	valid: boolean;
	issues: string[];
} {
	const issues: string[] = [];
	if (TRIPLE_BRACE_PATTERN.test(template)) {
		issues.push("Malformed triple-brace placeholder detected");
	}
	TRIPLE_BRACE_PATTERN.lastIndex = 0;
	if (EMPTY_PLACEHOLDER_PATTERN.test(template)) {
		issues.push("Empty {{}} placeholder detected");
	}
	EMPTY_PLACEHOLDER_PATTERN.lastIndex = 0;
	const stripped = template
		.replace(TRIPLE_BRACE_PATTERN, "")
		.replace(PROMPT_PLACEHOLDER_PATTERN, "");
	const unclosedOpen = /(?<!\{)\{\{(?!\{)/g.test(stripped);
	const unopenedClose = /(?<!\})\}\}(?!\})/g.test(stripped);
	if (unclosedOpen || unopenedClose) {
		issues.push("Unbalanced or invalid {{...}} placeholder syntax detected");
	}
	return { valid: issues.length === 0, issues };
}

/** Extract `{{variable}}` placeholder names from a template in appearance order. */
export function collectPromptVariables(template: string): string[] {
	return extractPromptPlaceholders(template);
}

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

export function normalizePromptSpec<I>(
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

export function renderPrompt<I>(spec: PromptSpec<I>): (input: I) => string {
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
