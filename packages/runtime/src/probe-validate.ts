/**
 * Probe definition validation — the ONE implementation behind both
 * `aqven probe validate <id>` (cli.ts probeCommand) and the API probe DTO
 * (api/probes.ts ProbeDetail.validation, studio-revisions R75).
 *
 * Performs static & pure dry-build checks (0 I/O to LLM/DB except reading a
 * declared golden JSON file) across prompts, schemas, promptedEnums,
 * allowedSets, workflow graph/resources, pattern logic (andCriticLoop,
 * andDivergent, andMerge), stability fields, golden alignment, and evaluate
 * contracts.
 *
 * CLI byte-identity contract: every item renders through validationItemText
 * as `${code}: ${message}` (code "" → raw message). Notes are full console lines.
 */
import {
	type FactoryDescriptor,
	factoryProvenance,
	hasDeferredMatcher,
	isFactoryMatcher,
} from "@aqven/matching";
import {
	ALLOWED_FIELD_META_KEY,
	collectAllowedMarkers,
	collectPromptVariables,
	createWorkflowChain,
	defineInference,
	isWithCompleteness,
} from "@aqven/patterns";
import { z } from "zod";
import { inspectZodMediaFields } from "./batch-validate";
import { componentName } from "./components";
import { type AqvenConfig, projectEmbedderOf } from "./config";
import { RuntimeValidationError } from "./errors";
import { serializeWorkflowGraph } from "./graph";
import type { ProbeDefinition } from "./runtime";
import { sampleFromJsonSchema } from "./selftest/json-schema-sample";
import {
	type FieldComparison,
	type FieldFeatureRule,
	type StabilityItem,
	goldenAlignmentIssues,
	loadGoldenItems,
	resolveCompareRules,
	stabilitySpecDiagnostics,
} from "./stability";

/** Definition-tab section a validation item points at (R75 click target).
 *  "golden" lives in the Review tab — the screen routes it there. */
export type ProbeValidationSection =
	| "fields"
	| "identity"
	| "pipeline"
	| "checks"
	| "golden"
	| "partition";

export interface ProbeValidationItem {
	/** Diagnostic family (CLI line prefix). "" for raw stability warnings. */
	code: string;
	/** The reason text AFTER the code prefix (CLI: `${code}: ${message}`). */
	message: string;
	/** Machine locator of the offending declaration (data-first UI card). */
	path?: string;
	/** Relevant Definition-tab section for the click-through (when known). */
	section?: ProbeValidationSection;
}

export interface ProbeValidationResult {
	issues: ProbeValidationItem[];
	warnings: ProbeValidationItem[];
	/** Full console lines the CLI prints verbatim (e.g. the golden-set note). */
	notes: string[];
}

/** The exact CLI line body of an item (FAIL/WARN prefix added by the CLI). */
export function validationItemText(item: ProbeValidationItem): string {
	return item.code ? `${item.code}: ${item.message}` : item.message;
}

export interface ValidateProbeOptions {
	/** Journal loader for golden SET bindings (API read path). Absent → the
	 *  CLI note: set alignment is checked against the live DB elsewhere. */
	loadGoldenSetRows?: (
		setName: string,
	) => Promise<Array<{ item_key: string; payload_json: unknown }>>;
	/** Project configuration (`aqven.config.ts`) used for workflow.config,
	 *  resources.embedder, and dead-config validation. */
	config?: AqvenConfig;
	/** All discovered probes in the project (enables project-wide
	 *  `no-dead-project-config` checking). */
	allProbes?: readonly ProbeDefinition[];
}

interface ValidationSink {
	issues: ProbeValidationItem[];
	warnings: ProbeValidationItem[];
	notes: string[];
}

interface PromptedEnumSnapshot {
	name: string;
	source: "input" | "output";
	entries: Array<{ value: string; description: string }>;
}

interface InferenceSpecLike {
	agent?: unknown;
	prompt?: unknown;
	input?: unknown;
	allowedSets?: Record<string, unknown>;
	output?: unknown;
	validators?: unknown[];
	callOptions?: Record<string, unknown>;
}

const PROMPTED_ENUM_MARKER = "x-prompted-enum";

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function unwrapOutputSchema(output: unknown): z.ZodType | undefined {
	if (isWithCompleteness(output)) return output.schema;
	if (output instanceof z.ZodType) return output;
	return undefined;
}

function unwrapZodObject(
	schema: unknown,
	visited = new Set<unknown>(),
): z.ZodObject<z.ZodRawShape> | undefined {
	if (!(schema instanceof z.ZodType) || visited.has(schema)) return undefined;
	visited.add(schema);
	if (schema instanceof z.ZodObject) return schema;
	if (
		schema instanceof z.ZodOptional ||
		schema instanceof z.ZodNullable ||
		schema instanceof z.ZodDefault ||
		schema instanceof z.ZodCatch ||
		schema instanceof z.ZodReadonly
	) {
		return unwrapZodObject(schema.unwrap(), visited);
	}
	if (schema instanceof z.ZodPipe) {
		return (
			unwrapZodObject(schema.def.in, visited) ??
			unwrapZodObject(schema.def.out, visited)
		);
	}
	return undefined;
}

function zodChildNodes(node: z.ZodType): unknown[] {
	if (node instanceof z.ZodObject) return Object.values(node.shape);
	if (node instanceof z.ZodArray) return [node.element];
	if (
		node instanceof z.ZodOptional ||
		node instanceof z.ZodNullable ||
		node instanceof z.ZodDefault ||
		node instanceof z.ZodCatch ||
		node instanceof z.ZodReadonly
	) {
		return [node.unwrap()];
	}
	if (node instanceof z.ZodPipe) return [node.def.in, node.def.out];
	if (node instanceof z.ZodDiscriminatedUnion || node instanceof z.ZodUnion) {
		return (node as unknown as { options: unknown[] }).options;
	}
	if (node instanceof z.ZodRecord) {
		return [node.def.keyType, node.def.valueType];
	}
	if (node instanceof z.ZodTuple) {
		return node.def.rest
			? [...node.def.items, node.def.rest]
			: [...node.def.items];
	}
	if (node instanceof z.ZodIntersection) {
		return [node.def.left, node.def.right];
	}
	return [];
}

function walkZodSchema(
	root: unknown,
	visit: (schema: z.ZodType) => void,
	visited = new Set<unknown>(),
): void {
	if (!(root instanceof z.ZodType) || visited.has(root)) return;
	visited.add(root);
	visit(root);
	for (const child of zodChildNodes(root)) {
		walkZodSchema(child, visit, visited);
	}
}

function findNonDurableTypes(schema: unknown): string[] {
	const found: string[] = [];
	walkZodSchema(schema, (node) => {
		if (node instanceof z.ZodMap) found.push("z.map()");
		else if (node instanceof z.ZodSet) found.push("z.set()");
		else if (node instanceof z.ZodDate) found.push("z.date()");
		else if (node instanceof z.ZodSymbol) found.push("z.symbol()");
		else if (node instanceof z.ZodFunction) found.push("z.function()");
		else if (node instanceof z.ZodBigInt) found.push("z.bigint()");
		else if (node instanceof z.ZodPromise) found.push("z.promise()");
		else if (node instanceof z.ZodNaN) found.push("z.nan()");
	});
	return [...new Set(found)];
}

function collectDescriptorThresholds(
	descriptor: FactoryDescriptor | undefined,
	out: number[],
): void {
	if (!descriptor) return;
	if (typeof descriptor.options?.threshold === "number") {
		out.push(descriptor.options.threshold);
	}
	if (Array.isArray(descriptor.children)) {
		for (const child of descriptor.children) {
			collectDescriptorThresholds(child, out);
		}
	} else if (descriptor.children && typeof descriptor.children === "object") {
		for (const child of Object.values(descriptor.children)) {
			collectDescriptorThresholds(child, out);
		}
	}
	if (Array.isArray(descriptor.entries)) {
		for (const entry of descriptor.entries) {
			collectDescriptorThresholds(entry.descriptor, out);
		}
	}
}

function checkThresholdRange(
	threshold: unknown,
	path: string,
	label: string,
	sink: ValidationSink,
	allowNonFiniteSkip = false,
): void {
	if (threshold === undefined) return;
	if (typeof threshold !== "number" || !Number.isFinite(threshold)) {
		if (!allowNonFiniteSkip) {
			sink.issues.push({
				code: "matcher-threshold-range",
				message: `${label} threshold must be a finite number in [0, 1] (got ${String(threshold)})`,
				path,
				section: "fields",
			});
		}
		return;
	}
	if (threshold < 0 || threshold > 1) {
		sink.issues.push({
			code: "matcher-threshold-range",
			message: `${label} threshold ${threshold} is outside [0, 1]`,
			path,
			section: "fields",
		});
	}
}

function checkMatcherThresholds(
	matcher: unknown,
	path: string,
	label: string,
	sink: ValidationSink,
): void {
	if (!matcher || typeof matcher !== "object") return;
	const thresholds: number[] = [];
	collectDescriptorThresholds(factoryProvenance(matcher), thresholds);
	for (const threshold of thresholds) {
		checkThresholdRange(threshold, path, label, sink);
	}
}

function fieldRuleNeedsEmbedder(declaration: unknown): boolean {
	if (declaration === "embedding") return true;
	if (hasDeferredMatcher(declaration)) return true;
	if (!isRecord(declaration)) return false;
	if (declaration.type === "embedding") return true;
	if ("matcher" in declaration && hasDeferredMatcher(declaration.matcher)) {
		return true;
	}
	if (declaration.type === "features" && isRecord(declaration.features)) {
		return Object.values(declaration.features).some((feature) =>
			featureRuleNeedsEmbedder(feature),
		);
	}
	return false;
}

function featureRuleNeedsEmbedder(rule: unknown): boolean {
	if (rule === "embedding") return true;
	if (hasDeferredMatcher(rule)) return true;
	if (!isRecord(rule)) return false;
	if (rule.rule === "embedding") return true;
	if ("matcher" in rule && hasDeferredMatcher(rule.matcher)) return true;
	return false;
}

function validateStability(
	definition: ProbeDefinition,
	sink: ValidationSink,
): { stabilityNeedsEmbedder: boolean } {
	const stability = definition.stability;
	const hasDeclarativePartition =
		Boolean(stability?.partition) &&
		typeof stability?.partition === "object" &&
		stability?.partition !== null &&
		!("extract" in stability.partition);
	const baseSpec =
		stability && hasDeclarativePartition
			? { ...stability, partition: undefined }
			: (stability ?? {});
	const diagnostics = stabilitySpecDiagnostics(baseSpec);
	const specIssues = [...diagnostics.issues];

	if (stability && hasDeclarativePartition) {
		const part = stability.partition as {
			of?: string;
			discriminatorField?: string;
			clusterBy: string | readonly string[];
		};
		const fields = stability.fields ?? {};
		if (part.of !== undefined) {
			const discField = part.discriminatorField ?? "kind";
			if (!Object.hasOwn(fields, discField)) {
				specIssues.push(
					`partition field "${discField}" is not declared in stability.fields`,
				);
			}
		}
		const clusterBy = Array.isArray(part.clusterBy)
			? part.clusterBy
			: [part.clusterBy];
		for (const field of clusterBy) {
			if (!Object.hasOwn(fields, field)) {
				specIssues.push(
					`partition clusterBy field "${field}" is not declared in stability.fields`,
				);
			}
		}
	}

	const uniqueSpecIssues = [...new Set(specIssues)];
	if (uniqueSpecIssues.length > 0) {
		sink.issues.push({
			code: "stability-fields",
			message: uniqueSpecIssues.join("; "),
			path: "stability.fields",
			section: "fields",
		});
	}
	for (const warning of diagnostics.warnings) {
		sink.warnings.push({ code: "", message: warning, section: "fields" });
	}

	let stabilityNeedsEmbedder = stability?.kernel === "embedding";
	const fields = stability?.fields ?? {};
	for (const [field, declaration] of Object.entries(fields)) {
		if (fieldRuleNeedsEmbedder(declaration)) {
			stabilityNeedsEmbedder = true;
		}
		const fieldPath = `stability.fields.${field}`;
		if (isFactoryMatcher(declaration)) {
			checkMatcherThresholds(
				declaration,
				fieldPath,
				`stability field "${field}"`,
				sink,
			);
		} else if (isRecord(declaration)) {
			if ("threshold" in declaration) {
				checkThresholdRange(
					declaration.threshold,
					`${fieldPath}.threshold`,
					`stability field "${field}"`,
					sink,
					true,
				);
			}
			if ("matcher" in declaration) {
				checkMatcherThresholds(
					declaration.matcher,
					fieldPath,
					`stability field "${field}"`,
					sink,
				);
			}
			if (declaration.type === "features" && isRecord(declaration.features)) {
				for (const [featureName, rawFeature] of Object.entries(
					declaration.features,
				)) {
					const feature = rawFeature as FieldFeatureRule;
					const featurePath = `${fieldPath}.features.${featureName}`;
					if (isFactoryMatcher(feature)) {
						checkMatcherThresholds(
							feature,
							featurePath,
							`stability field "${field}" feature "${featureName}"`,
							sink,
						);
					} else if (isRecord(feature)) {
						if ("threshold" in feature) {
							checkThresholdRange(
								feature.threshold,
								`${featurePath}.threshold`,
								`stability field "${field}" feature "${featureName}"`,
								sink,
								true,
							);
						}
						if ("matcher" in feature) {
							checkMatcherThresholds(
								feature.matcher,
								featurePath,
								`stability field "${field}" feature "${featureName}"`,
								sink,
							);
						}
					}
				}
			}
		}
	}
	for (const [field, override] of Object.entries(stability?.compare ?? {})) {
		if (isRecord(override) && "threshold" in override) {
			checkThresholdRange(
				override.threshold,
				`stability.compare.${field}.threshold`,
				`stability compare "${field}"`,
				sink,
				true,
			);
		}
	}
	return { stabilityNeedsEmbedder };
}

function createBenignProbeValueProxy(depth = 0): unknown {
	if (depth > 6) return 0;
	const base: unknown[] = [];
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop === Symbol.toPrimitive) return () => 0;
			if (prop === "valueOf") return () => 0;
			if (prop === "toString") return () => "";
			if (prop in target) {
				const val = Reflect.get(target, prop, receiver);
				return typeof val === "function" ? val.bind(target) : val;
			}
			if (typeof prop === "symbol") return undefined;
			return createBenignProbeValueProxy(depth + 1);
		},
	});
}

function sampleSchemaOrProxy(schema: unknown): unknown {
	if (schema instanceof z.ZodType) {
		try {
			const jsonSchema = z.toJSONSchema(schema);
			return sampleFromJsonSchema(jsonSchema);
		} catch {
			// Fall back to benign proxy when schema is not JSON-Schema representable.
		}
	}
	return createBenignProbeValueProxy();
}

function inspectAmbiguousMetricKeys(
	entry: unknown,
	definition: ProbeDefinition,
): string[] | undefined {
	const runFn =
		typeof entry === "function"
			? (entry as (ctx: unknown) => unknown)
			: isRecord(entry) && typeof entry.run === "function"
				? (entry.run as (ctx: unknown) => unknown)
				: undefined;
	if (!runFn) return undefined;
	try {
		const sampleResult = sampleSchemaOrProxy(definition.workflow?.result);
		const sampleInput = sampleSchemaOrProxy(definition.workflow?.input);
		const stubJournal = new Proxy(
			{},
			{
				get() {
					return () => {
						throw new RuntimeValidationError(
							"journal unavailable during static validation",
						);
					};
				},
			},
		);
		const out = runFn({
			journal: stubJournal,
			runId: "validate-dry-run",
			result: sampleResult,
			input: sampleInput,
			items: [],
		});
		if (out && typeof (out as { then?: unknown }).then === "function") {
			(out as Promise<unknown>).catch(() => {});
			return undefined;
		}
		if (!isRecord(out)) return undefined;
		const numericKeys = Object.entries(out)
			.filter(([, v]) => typeof v === "number" && Number.isFinite(v))
			.map(([k]) => k);
		return numericKeys.length > 1 ? numericKeys : undefined;
	} catch {
		return undefined;
	}
}

function validateContentAndEvaluate(
	definition: ProbeDefinition,
	sink: ValidationSink,
): void {
	const content = definition.content?.() as
		| {
				agents?: { instructions?: string; model?: string }[];
				steps?: unknown[];
				checks?: unknown[];
		  }
		| undefined;
	if (content) {
		for (const [index, agent] of (content.agents ?? []).entries()) {
			if (!agent.instructions) {
				sink.issues.push({
					code: "content-hash-coverage",
					message: `agent[${index}] has no instructions — prompt changes would not change probe_hash`,
					path: `content.agents[${index}].instructions`,
					section: "pipeline",
				});
			}
			if (!agent.model) {
				sink.issues.push({
					code: "content-hash-coverage",
					message: `agent[${index}] has no model`,
					path: `content.agents[${index}].model`,
					section: "pipeline",
				});
			}
		}
	}

	const evaluate = definition.evaluate as
		| (ProbeDefinition["evaluate"] & {
				components?: {
					checks?: unknown[];
					metrics?: unknown[];
				};
		  })
		| undefined;
	if (!evaluate) {
		if (!content || (content.checks ?? []).length === 0) {
			sink.issues.push({
				code: "evaluate-contract",
				message: "probe declares no checks — the run can pass vacuously",
				path: content ? "content.checks" : "evaluate.checks",
				section: "checks",
			});
		}
		return;
	}

	const components = evaluate.components;
	if (!components) {
		if (content && (content.checks ?? []).length === 0) {
			sink.issues.push({
				code: "evaluate-contract",
				message: "probe declares no checks — the run can pass vacuously",
				path: "content.checks",
				section: "checks",
			});
		}
		sink.warnings.push({
			code: "evaluate-contract",
			message:
				"evaluate is an opaque function without declarative components — checks and metrics cannot be statically validated; prefer evaluate: { checks, metrics }",
			path: "evaluate",
			section: "checks",
		});
		return;
	}

	const checks = components.checks ?? [];
	if (checks.length === 0) {
		sink.issues.push({
			code: "evaluate-contract",
			message: "probe declares no checks — the run can pass vacuously",
			path: "evaluate.checks",
			section: "checks",
		});
	}

	const seenChecks = new Set<string>();
	for (const [index, entry] of checks.entries()) {
		const name = componentName(entry, `custom-check-${index + 1}`);
		if (seenChecks.has(name)) {
			sink.issues.push({
				code: "evaluate-contract",
				message: `duplicate check name "${name}" — rename each check uniquely`,
				path: `evaluate.checks[${index}]`,
				section: "checks",
			});
		}
		seenChecks.add(name);
	}

	const metrics = components.metrics ?? [];
	if (metrics.length === 0) {
		sink.warnings.push({
			code: "evaluate-contract",
			message:
				"probe declares no metrics — summary views have no KPIs (declare evaluate.metrics with a primary: true metric)",
			path: "evaluate.metrics",
			section: "checks",
		});
		return;
	}
	const seenMetrics = new Set<string>();
	let hasPrimary = false;
	const metaMetrics = definition.contractMeta?.metrics ?? [];
	for (const [index, entry] of metrics.entries()) {
		const name = componentName(entry, `custom-metric-${index + 1}`);
		if (seenMetrics.has(name)) {
			sink.issues.push({
				code: "evaluate-contract",
				message: `duplicate metric name "${name}" — rename each metric uniquely`,
				path: `evaluate.metrics[${index}]`,
				section: "checks",
			});
		}
		seenMetrics.add(name);
		const entryMeta =
			entry && (typeof entry === "object" || typeof entry === "function")
				? (entry as {
						primary?: unknown;
						headlineKey?: unknown;
						kind?: unknown;
					})
				: undefined;
		const sidecar = metaMetrics.find((m) => m.name === name);
		const isPrimary = entryMeta?.primary === true || sidecar?.primary === true;
		if (isPrimary) {
			hasPrimary = true;
			const hasHeadlineKey =
				(typeof entryMeta?.headlineKey === "string" &&
					entryMeta.headlineKey.trim().length > 0) ||
				(typeof sidecar?.headlineKey === "string" &&
					sidecar.headlineKey.trim().length > 0);
			const hasKind =
				(typeof entryMeta?.kind === "string" &&
					entryMeta.kind.trim().length > 0) ||
				(typeof sidecar?.kind === "string" && sidecar.kind.trim().length > 0);
			if (!hasHeadlineKey && !hasKind) {
				const ambiguousKeys = inspectAmbiguousMetricKeys(entry, definition);
				if (ambiguousKeys) {
					sink.warnings.push({
						code: "ambiguous-primary-metric",
						message: `primary metric "${name}" has no headlineKey or kind and returns an object with ${ambiguousKeys.length} numeric properties (${ambiguousKeys.join(", ")}) — declare headlineKey or use metric.scalar / metric.ratio`,
						path: `evaluate.metrics[${index}]`,
						section: "checks",
					});
				}
			}
		}
	}
	if (!hasPrimary && metaMetrics.some((m) => m.primary === true)) {
		hasPrimary = true;
	}
	if (!hasPrimary) {
		sink.warnings.push({
			code: "evaluate-contract",
			message:
				"no metric is marked with primary: true — summary views have no primary KPI",
			path: "evaluate.metrics",
			section: "checks",
		});
	}
}

function collectPromptedEnumOccurrences(
	jsonSchema: unknown,
	source: "input" | "output",
): PromptedEnumSnapshot[] {
	const found: PromptedEnumSnapshot[] = [];
	const walk = (node: unknown): void => {
		if (!node || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		const name = record[PROMPTED_ENUM_MARKER];
		if (typeof name === "string" && Array.isArray(record.anyOf)) {
			found.push({
				name,
				source,
				entries: (
					record.anyOf as Array<{ const?: unknown; description?: unknown }>
				).map((branch) => ({
					value: String(branch.const ?? ""),
					description:
						typeof branch.description === "string" ? branch.description : "",
				})),
			});
		}
		for (const value of Object.values(record)) {
			if (value && typeof value === "object") walk(value);
		}
	};
	walk(jsonSchema);
	return found;
}

function agentPropsOf(agent: unknown): {
	hasAgent: boolean;
	model?: string;
	instructions?: string;
} {
	if (!agent || typeof agent !== "object") return { hasAgent: false };
	const record = agent as Record<string, unknown>;
	const model =
		typeof record.model === "string"
			? record.model
			: record.model
				? "<object>"
				: "";
	const instructions =
		typeof record.instructions === "string"
			? record.instructions
			: typeof record.instructions === "function"
				? "<dynamic>"
				: "";
	return { hasAgent: true, model, instructions };
}

function promptSourceOf(prompt: unknown): {
	source?: string;
	vars?: string[];
} {
	if (typeof prompt === "string") return { source: prompt };
	if (!prompt || typeof prompt !== "object") return {};
	const record = prompt as Record<string, unknown>;
	const source =
		typeof record.source === "string"
			? record.source
			: typeof record.template === "string"
				? record.template
				: undefined;
	const vars = Array.isArray(record.declaredVarKeys)
		? record.declaredVarKeys.map(String)
		: isRecord(record.vars)
			? Object.keys(record.vars)
			: isRecord(record.variables)
				? Object.keys(record.variables)
				: undefined;
	return { source, vars };
}

function validateInferences(
	definition: ProbeDefinition,
	sink: ValidationSink,
): void {
	const workflowInferences = (definition.workflow?.inferences ?? {}) as Record<
		string,
		unknown
	>;
	const probeInferences = (definition.inferences ?? {}) as Record<
		string,
		unknown
	>;
	const allInferences: Record<string, unknown> = {
		...workflowInferences,
		...probeInferences,
	};

	for (const [name, rawSpec] of Object.entries(allInferences)) {
		if (!isRecord(rawSpec)) continue;
		const spec = rawSpec as InferenceSpecLike;
		const infPath =
			name in probeInferences
				? `inferences.${name}`
				: `workflow.inferences.${name}`;

		// 1. agent-contract
		const agentInfo = agentPropsOf(spec.agent);
		if (agentInfo.hasAgent || definition.workflow) {
			if (!agentInfo.hasAgent) {
				sink.issues.push({
					code: "agent-contract",
					message: `inference "${name}" has no agent`,
					path: `${infPath}.agent`,
					section: "pipeline",
				});
			} else {
				if (
					!agentInfo.instructions ||
					agentInfo.instructions.trim().length === 0
				) {
					sink.issues.push({
						code: "agent-contract",
						message: `inference "${name}" agent has no instructions`,
						path: `${infPath}.agent.instructions`,
						section: "pipeline",
					});
				}
				if (!agentInfo.model || agentInfo.model.trim().length === 0) {
					sink.issues.push({
						code: "agent-contract",
						message: `inference "${name}" agent has no model`,
						path: `${infPath}.agent.model`,
						section: "pipeline",
					});
				}
			}
		}

		// 2. allowedSets ↔ allowedField markers & universe references
		const declared = Object.keys(spec.allowedSets ?? {});
		if (typeof spec.output !== "function") {
			const markers = collectAllowedMarkers(spec.output);
			for (const declaredName of declared) {
				if (!markers.includes(declaredName)) {
					sink.issues.push({
						code: "allowed-set-mismatch",
						message: `inference "${name}": allowed set "${declaredName}" is declared but has no allowedField marker in the output schema`,
						path: `${infPath}.allowedSets.${declaredName}`,
						section: "pipeline",
					});
				}
			}
			for (const marker of markers) {
				if (!declared.includes(marker)) {
					sink.issues.push({
						code: "allowed-set-mismatch",
						message: `inference "${name}": allowedField("${marker}") in the output schema has no allowedSets selector`,
						path: `${infPath}.output`,
						section: "pipeline",
					});
				}
			}
		}
		if (isWithCompleteness(spec.output)) {
			if (!declared.includes(spec.output.universe)) {
				sink.issues.push({
					code: "universe-ref-missing",
					message: `inference "${name}" withCompleteness references universe "${spec.output.universe}" which is not declared in allowedSets`,
					path: `${infPath}.output`,
					section: "pipeline",
				});
			}
		}
		for (const validator of spec.validators ?? []) {
			const meta = (validator as { meta?: unknown })?.meta;
			if (
				isRecord(meta) &&
				meta.kind === "exactCoverage" &&
				typeof meta.universe === "string" &&
				!declared.includes(meta.universe)
			) {
				sink.issues.push({
					code: "universe-ref-missing",
					message: `inference "${name}" validator exactCoverage references universe "${meta.universe}" which is not declared in allowedSets`,
					path: `${infPath}.validators`,
					section: "pipeline",
				});
			}
		}

		// 3. Schemas, JSON Schema representability, promptedEnums, strict/bare enums
		const inputSchema =
			spec.input instanceof z.ZodType ? spec.input : undefined;
		const outputSchema = unwrapOutputSchema(spec.output);
		let inputJsonSchema: unknown;
		let outputJsonSchema: unknown;

		if (inputSchema) {
			try {
				inputJsonSchema = z.toJSONSchema(inputSchema);
			} catch (error) {
				sink.warnings.push({
					code: "schema-json-unrepresentable",
					message: `inference "${name}" input schema is not JSON-Schema representable (${error instanceof Error ? error.message : String(error)}) — schema format and promptedEnums cannot be auto-appended`,
					path: `${infPath}.input`,
					section: "pipeline",
				});
			}
		}
		if (outputSchema) {
			try {
				outputJsonSchema = z.toJSONSchema(outputSchema);
			} catch (error) {
				sink.issues.push({
					code: "schema-json-unrepresentable",
					message: `inference "${name}" output schema is not JSON-Schema representable (${error instanceof Error ? error.message : String(error)})`,
					path: `${infPath}.output`,
					section: "pipeline",
				});
			}
		}

		// promptedEnum collision & blank description
		const enumOccurrences = [
			...collectPromptedEnumOccurrences(inputJsonSchema, "input"),
			...collectPromptedEnumOccurrences(outputJsonSchema, "output"),
		];
		const seenEnums = new Map<string, PromptedEnumSnapshot["entries"]>();
		const reportedCollisions = new Set<string>();
		const reportedBlankDesc = new Set<string>();
		for (const occ of enumOccurrences) {
			const prev = seenEnums.get(occ.name);
			if (
				prev &&
				!reportedCollisions.has(occ.name) &&
				JSON.stringify(prev) !== JSON.stringify(occ.entries)
			) {
				reportedCollisions.add(occ.name);
				sink.issues.push({
					code: "prompted-enum-collision",
					message: `inference "${name}" defines promptedEnum "${occ.name}" multiple times with conflicting entries — align entries or use distinct enum names`,
					path: `${infPath}.${occ.source}`,
					section: "pipeline",
				});
			} else if (!prev) {
				seenEnums.set(occ.name, occ.entries);
			}
			for (const entry of occ.entries) {
				const key = `${occ.source}:${occ.name}:${entry.value}`;
				if (
					entry.description.trim().length === 0 &&
					!reportedBlankDesc.has(key)
				) {
					reportedBlankDesc.add(key);
					sink.warnings.push({
						code: "prompted-enum-blank-desc",
						message: `inference "${name}" promptedEnum "${occ.name}" entry "${entry.value}" has a blank description`,
						path: `${infPath}.${occ.source}`,
						section: "pipeline",
					});
				}
			}
		}

		// bare-enum-in-output & output-object-not-strict
		if (outputSchema) {
			let warnedNotStrict = false;
			let warnedBareEnum = false;
			walkZodSchema(outputSchema, (node) => {
				if (node instanceof z.ZodObject && !warnedNotStrict) {
					const def = (
						node as unknown as {
							_zod?: {
								def?: { catchall?: { _zod?: { def?: { type?: string } } } };
							};
						}
					)._zod?.def;
					if (def?.catchall?._zod?.def?.type !== "never") {
						warnedNotStrict = true;
						sink.warnings.push({
							code: "output-object-not-strict",
							message: `inference "${name}" output schema contains z.object(...) without .strict() — add .strict() for additionalProperties: false`,
							path: `${infPath}.output`,
							section: "pipeline",
						});
					}
				}
				if (node instanceof z.ZodEnum && !warnedBareEnum) {
					if (node.options.length >= 2) {
						const meta = z.core.globalRegistry.get(node);
						const desc = node.description ?? meta?.description;
						const isPrompted = typeof meta?.[PROMPTED_ENUM_MARKER] === "string";
						const isAllowed =
							typeof meta?.[ALLOWED_FIELD_META_KEY] === "string";
						if (
							(!desc || String(desc).trim().length === 0) &&
							!isPrompted &&
							!isAllowed
						) {
							warnedBareEnum = true;
							const shown = node.options
								.slice(0, 4)
								.map((o) => JSON.stringify(o))
								.join(", ");
							const enumPreview = `${shown}${node.options.length > 4 ? `, … (+${node.options.length - 4} more)` : ""}`;
							sink.warnings.push({
								code: "bare-enum-in-output",
								message: `inference "${name}" output schema contains a bare z.enum([${enumPreview}]) without .describe() or promptedEnum`,
								path: `${infPath}.output`,
								section: "pipeline",
							});
						}
					}
				}
			});
		}

		// 4. Prompt template static checks
		const { source, vars } = promptSourceOf(spec.prompt);
		if (source !== undefined) {
			const hasTriple = /\{\{\{[^}]*\}\}\}/.test(source);
			const hasSpacedBraces =
				/\{\{\s+[^}\s][^}]*\}\}|\{\{[^}\s][^}]*\s+\}\}/.test(source);
			if (hasTriple || hasSpacedBraces) {
				sink.warnings.push({
					code: "prompt-malformed-braces",
					message: `inference "${name}" prompt contains malformed braces ({{ foo }} with inner whitespace or {{{...}}})`,
					path: `${infPath}.prompt`,
					section: "pipeline",
				});
			}

			const placeholders = new Set<string>(collectPromptVariables(source));
			const varKeys = vars ?? [];
			const varSet = new Set(varKeys);
			const inputObject = unwrapZodObject(inputSchema);
			const inputKeys = new Set(
				inputObject ? Object.keys(inputObject.shape) : [],
			);

			for (const placeholder of placeholders) {
				if (!varSet.has(placeholder) && !inputKeys.has(placeholder)) {
					sink.issues.push({
						code: "prompt-missing-var",
						message: `inference "${name}" prompt uses "{{${placeholder}}}" which is missing from prompt.vars and top-level input schema — declare vars.${placeholder} or add "${placeholder}" to input`,
						path: `${infPath}.prompt`,
						section: "pipeline",
					});
				}
			}
			for (const varKey of varKeys) {
				if (!placeholders.has(varKey)) {
					sink.warnings.push({
						code: "prompt-unused-var",
						message: `inference "${name}" prompt.vars declares "${varKey}" which never appears as "{{${varKey}}}" in prompt.source`,
						path: `${infPath}.prompt`,
						section: "pipeline",
					});
				}
			}
			if (
				inputSchema instanceof z.ZodObject &&
				Object.keys(inputSchema.shape).length > 0 &&
				placeholders.size === 0 &&
				!hasTriple &&
				!hasSpacedBraces
			) {
				sink.warnings.push({
					code: "prompt-no-placeholders",
					message: `inference "${name}" has a non-empty input schema but prompt template has no {{...}} placeholders`,
					path: `${infPath}.prompt`,
					section: "pipeline",
				});
			}

			// prompted-enum-duplicated
			if (seenEnums.size > 0) {
				const hasHeader = source.includes("Enums and values:");
				const hasManualList = [...seenEnums.entries()].some(
					([enumName, entries]) =>
						entries.length >= 2 &&
						(source.includes(`${enumName}:`) ||
							entries.every((entry) =>
								new RegExp(
									`(?:^|\\n)\\s*[-*]\\s*["'\`]?${escapeRegExp(entry.value)}["'\`]?\\b`,
								).test(source),
							)) &&
						entries.every((entry) => source.includes(entry.value)),
				);
				if (hasHeader || hasManualList) {
					sink.warnings.push({
						code: "prompted-enum-duplicated",
						message: `inference "${name}" prompt manually duplicates promptedEnum values already auto-appended at runtime`,
						path: `${infPath}.prompt`,
						section: "pipeline",
					});
				}
			}
		}
	}
}

interface CapturedBuildCalls {
	criticLoops: Array<Record<string, unknown>>;
	divergents: Array<Record<string, unknown>>;
	merges: Array<Record<string, unknown>>;
	realChain: { id?: unknown; config?: { id?: unknown }; steps?: unknown };
	builtChain: unknown;
}

function createStubInference(
	name: string,
	rawSpec: unknown,
	specMap: WeakMap<object, { name: string; spec: Record<string, unknown> }>,
): unknown {
	const spec = isRecord(rawSpec) ? rawSpec : {};
	const agentInfo = agentPropsOf(spec.agent);
	const stubAgent = {
		name:
			isRecord(spec.agent) && typeof spec.agent.name === "string"
				? spec.agent.name
				: name,
		instructions: agentInfo.instructions ?? "",
		model: agentInfo.model ?? "",
		generateText: async () => {
			throw new RuntimeValidationError(
				"stub agent cannot generateText during validation",
			);
		},
	};
	let materialized: Record<string, unknown>;
	if (
		agentInfo.hasAgent &&
		spec.prompt !== undefined &&
		spec.output !== undefined
	) {
		try {
			materialized = defineInference(
				{ agent: () => stubAgent as never },
				spec as never,
			) as unknown as Record<string, unknown>;
			const baseWithOverrides = materialized.withOverrides as
				| ((overrides: Record<string, unknown>) => unknown)
				| undefined;
			if (typeof baseWithOverrides === "function") {
				materialized.withOverrides = (overrides: Record<string, unknown>) => {
					const overridden = createStubInference(
						name,
						{ ...spec, ...overrides },
						specMap,
					);
					return overridden;
				};
			}
		} catch {
			materialized = {
				agent: stubAgent,
				prompt: () => "",
				input: spec.input,
				output: spec.output,
				callOptions: spec.callOptions,
				run: async () => undefined,
				runDetailed: async () => ({ output: undefined }),
				withOverrides: (overrides: Record<string, unknown>) =>
					createStubInference(name, { ...spec, ...overrides }, specMap),
			};
		}
	} else {
		materialized = {
			agent: stubAgent,
			prompt: () => "",
			input: spec.input,
			output: spec.output,
			callOptions: spec.callOptions,
			run: async () => undefined,
			runDetailed: async () => ({ output: undefined }),
			withOverrides: (overrides: Record<string, unknown>) =>
				createStubInference(name, { ...spec, ...overrides }, specMap),
		};
	}
	specMap.set(materialized, { name, spec });
	return materialized;
}

function checkDuplicateStepIds(
	nodes: ReturnType<typeof serializeWorkflowGraph>["nodes"],
	parentPath: string,
	sink: ValidationSink,
	reportedTopLevel?: Set<string>,
): void {
	const seen = new Set<string>();
	for (const node of nodes) {
		if (seen.has(node.id)) {
			if (parentPath === "" && reportedTopLevel) {
				reportedTopLevel.add(node.id);
			}
			sink.issues.push({
				code: "duplicate-step-id",
				message: `duplicate step id "${node.id}"${parentPath ? ` inside "${parentPath}"` : ""} — ensure each step id is unique within its scope`,
				path: parentPath
					? `workflow.steps.${parentPath}.${node.id}`
					: `workflow.steps.${node.id}`,
				section: "pipeline",
			});
		}
		seen.add(node.id);
		if (node.children && node.children.length > 0) {
			checkDuplicateStepIds(
				node.children,
				parentPath ? `${parentPath}.${node.id}` : node.id,
				sink,
				reportedTopLevel,
			);
		}
	}
}

function checkMergeFields(
	mergeCfg: Record<string, unknown>,
	sink: ValidationSink,
): boolean {
	if (!isRecord(mergeCfg.fields)) return false;
	const stepId = typeof mergeCfg.id === "string" ? mergeCfg.id : "merge";
	let usesDeferredEmbedder = false;
	for (const [fieldName, rawEntry] of Object.entries(mergeCfg.fields)) {
		const matcher = isFactoryMatcher(rawEntry)
			? rawEntry
			: isRecord(rawEntry)
				? rawEntry.matcher
				: undefined;
		if (hasDeferredMatcher(matcher)) {
			usesDeferredEmbedder = true;
		}
		checkMatcherThresholds(
			matcher,
			`workflow.steps.${stepId}.fields.${fieldName}`,
			`andMerge "${stepId}" field "${fieldName}"`,
			sink,
		);
	}
	return usesDeferredEmbedder;
}

function writerSignature(
	writer: unknown,
	specMap: WeakMap<object, { name: string; spec: Record<string, unknown> }>,
): string | undefined {
	if (!isRecord(writer) || !isRecord(writer.inference)) return undefined;
	const tracked = specMap.get(writer.inference)?.spec;
	const agent =
		tracked?.agent ?? (writer.inference as { agent?: unknown }).agent;
	const agentInfo = agentPropsOf(agent);
	const promptInfo = promptSourceOf(tracked?.prompt);
	if (!agentInfo.model || !agentInfo.instructions || !promptInfo.source) {
		return undefined;
	}
	return JSON.stringify([
		agentInfo.model,
		agentInfo.instructions,
		promptInfo.source,
	]);
}

function validateWorkflowAndConfig(
	definition: ProbeDefinition,
	options: ValidateProbeOptions | undefined,
	sink: ValidationSink,
): { workflowNeedsEmbedder: boolean } {
	const workflow = definition.workflow as
		| (ProbeDefinition["workflow"] & { config?: z.ZodType })
		| undefined;

	// Project-wide dead config check even if this probe itself has no workflow.config
	const configObj = options?.config?.config;
	if (configObj && options?.allProbes) {
		const knownKeys = new Set<string>();
		for (const candidate of options.allProbes) {
			const candidateConfig = unwrapZodObject(
				(candidate.workflow as { config?: unknown } | undefined)?.config,
			);
			if (candidateConfig) {
				for (const key of Object.keys(candidateConfig.shape)) {
					knownKeys.add(key);
				}
			}
		}
		for (const key of Object.keys(configObj)) {
			if (!knownKeys.has(key)) {
				sink.warnings.push({
					code: "no-dead-project-config",
					message: `aqven.config key "${key}" is not declared in any discovered probe workflow.config schema — remove unused key or declare it in workflow.config`,
					path: `config.${key}`,
					section: "pipeline",
				});
			}
		}
	}

	if (!workflow) {
		return { workflowNeedsEmbedder: false };
	}

	// 1. non-durable-workflow-schema
	const badInputTypes = workflow.input
		? findNonDurableTypes(workflow.input)
		: [];
	if (badInputTypes.length > 0) {
		sink.issues.push({
			code: "non-durable-workflow-schema",
			message: `workflow.input uses non-JSON-durable types (${badInputTypes.join(", ")}) incompatible with durable checkpoints`,
			path: "workflow.input",
			section: "pipeline",
		});
	}
	const badResultTypes = workflow.result
		? findNonDurableTypes(workflow.result)
		: [];
	if (badResultTypes.length > 0) {
		sink.issues.push({
			code: "non-durable-workflow-schema",
			message: `workflow.result uses non-JSON-durable types (${badResultTypes.join(", ")}) incompatible with durable checkpoints`,
			path: "workflow.result",
			section: "pipeline",
		});
	}

	// 2. probe-workflow-contract
	if (workflow.id && definition.id !== workflow.id) {
		sink.warnings.push({
			code: "probe-workflow-contract",
			message: `probe.id "${definition.id}" differs from workflow.id "${workflow.id}"`,
			path: "id",
			section: "pipeline",
		});
	}
	if (!workflow.result) {
		sink.warnings.push({
			code: "probe-workflow-contract",
			message: `workflow "${workflow.id ?? definition.id}" declares no result schema`,
			path: "workflow.result",
			section: "pipeline",
		});
	}
	if (
		workflow.input &&
		!definition.prepareInput &&
		workflow.input instanceof z.ZodType &&
		!workflow.input.safeParse({ datasetPath: "dataset.json" }).success
	) {
		sink.warnings.push({
			code: "probe-workflow-contract",
			message:
				"probe declares non-legacy workflow.input without prepareInput — runtime default { datasetPath, limit } will fail schema parsing",
			path: "prepareInput",
			section: "pipeline",
		});
	}

	// 3. workflow-config-invalid & probe-level no-dead-project-config
	const rawConfig: Record<string, unknown> = {
		...(options?.config?.config ?? {}),
		...(options?.config?.probes?.[definition.id] ?? {}),
	};
	let resolvedConfig = rawConfig;
	if (workflow.config && typeof workflow.config.safeParse === "function") {
		const parsed = workflow.config.safeParse(rawConfig);
		if (!parsed.success) {
			const detail = parsed.error.issues
				.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
				.join("; ");
			sink.issues.push({
				code: "workflow-config-invalid",
				message: `project config failed workflow.config validation (${detail})`,
				path: "workflow.config",
				section: "pipeline",
			});
			const fallback = workflow.config.safeParse({});
			resolvedConfig =
				fallback.success && isRecord(fallback.data) ? fallback.data : {};
		} else if (isRecord(parsed.data)) {
			resolvedConfig = parsed.data;
		}
		const probeOverrides = options?.config?.probes?.[definition.id];
		const configObject = unwrapZodObject(workflow.config);
		if (probeOverrides && configObject) {
			const shape = configObject.shape;
			for (const key of Object.keys(probeOverrides)) {
				if (!(key in shape)) {
					sink.warnings.push({
						code: "no-dead-project-config",
						message: `aqven.config probes["${definition.id}"].${key} is not declared in workflow.config — remove unused override or declare "${key}" in workflow.config`,
						path: `probes.${definition.id}.${key}`,
						section: "pipeline",
					});
				}
			}
		}
	}

	// 4. Dry-build workflow.build(...)
	const specMap = new WeakMap<
		object,
		{ name: string; spec: Record<string, unknown> }
	>();
	const rawInferences = {
		...(workflow.inferences ?? {}),
		...(definition.inferences ?? {}),
	};
	const stubInferences = Object.fromEntries(
		Object.entries(rawInferences).map(([key, rawSpec]) => [
			key,
			createStubInference(key, rawSpec, specMap),
		]),
	);
	const accessedInferences = new Set<string>();
	const stubDeps = new Proxy(stubInferences, {
		get(target, prop, receiver) {
			if (typeof prop === "string" && prop in target) {
				accessedInferences.add(prop);
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	const dryBuildResources = {
		embedder: async (texts: string[]) => texts.map(() => [0]),
	};
	const realChain = createWorkflowChain(
		{
			id: workflow.id ?? definition.id,
			name: workflow.name ?? definition.id,
			input: workflow.input as z.ZodTypeAny,
			result: (workflow.result ?? z.any()) as z.ZodTypeAny,
		},
		dryBuildResources,
	);
	const captured: CapturedBuildCalls = {
		criticLoops: [],
		divergents: [],
		merges: [],
		realChain: realChain as unknown as CapturedBuildCalls["realChain"],
		builtChain: undefined,
	};
	const fallbackTopLevelIds: string[] = [];
	const recordFallbackId = (cfg: unknown): void => {
		if (isRecord(cfg) && typeof cfg.id === "string") {
			fallbackTopLevelIds.push(cfg.id);
		}
	};
	const spyChain = new Proxy(realChain, {
		get(target, prop, receiver) {
			if (prop === "andCriticLoop") {
				return (cfg: Record<string, unknown>) => {
					captured.criticLoops.push(cfg);
					recordFallbackId(cfg);
					try {
						(
							target as unknown as Record<string, (c: unknown) => unknown>
						).andCriticLoop(cfg);
					} catch {
						// Static critic-loop diagnostics report the underlying config error.
					}
					return receiver;
				};
			}
			if (prop === "andDivergent") {
				return (cfg: Record<string, unknown>) => {
					captured.divergents.push(cfg);
					recordFallbackId(cfg);
					try {
						(
							target as unknown as Record<string, (c: unknown) => unknown>
						).andDivergent(cfg);
					} catch {
						// Static divergent diagnostics report the underlying config error.
					}
					return receiver;
				};
			}
			if (prop === "andMerge") {
				return (cfg: Record<string, unknown>) => {
					captured.merges.push(cfg);
					recordFallbackId(cfg);
					try {
						(
							target as unknown as Record<string, (c: unknown) => unknown>
						).andMerge(cfg);
					} catch {
						// Static merge diagnostics report the underlying config error.
					}
					return receiver;
				};
			}
			const value = Reflect.get(target, prop, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				if (args.length > 0) recordFallbackId(args[0]);
				const result = (value as (...a: unknown[]) => unknown).apply(
					target,
					args,
				);
				return result === target ? receiver : result;
			};
		},
	});

	try {
		captured.builtChain = workflow.build(stubDeps as never, {
			chain: spyChain as never,
			resources: dryBuildResources,
			config: resolvedConfig,
			stability: resolvedConfig,
		});
	} catch (error) {
		sink.issues.push({
			code: "workflow-dry-build",
			message: `workflow.build failed during static validation: ${error instanceof Error ? error.message : String(error)}`,
			path: "workflow.build",
			section: "pipeline",
		});
		return { workflowNeedsEmbedder: false };
	}

	// unused-inference
	for (const key of Object.keys(workflow.inferences ?? {})) {
		if (!accessedInferences.has(key)) {
			sink.warnings.push({
				code: "unused-inference",
				message: `inference "${key}" is declared in workflow.inferences but never read in workflow.build`,
				path: `workflow.inferences.${key}`,
				section: "pipeline",
			});
		}
	}

	// Graph step checks: duplicate-step-id & invalid-resume-step
	const graphTarget =
		captured.builtChain &&
		typeof captured.builtChain === "object" &&
		"steps" in captured.builtChain
			? (captured.builtChain as CapturedBuildCalls["realChain"])
			: captured.realChain;
	const graph = serializeWorkflowGraph(graphTarget);
	const reportedTopLevelDuplicates = new Set<string>();
	checkDuplicateStepIds(graph.nodes, "", sink, reportedTopLevelDuplicates);
	const seenFallbackIds = new Set<string>();
	for (const id of fallbackTopLevelIds) {
		if (seenFallbackIds.has(id) && !reportedTopLevelDuplicates.has(id)) {
			reportedTopLevelDuplicates.add(id);
			sink.issues.push({
				code: "duplicate-step-id",
				message: `duplicate step id "${id}" — ensure each step id is unique within its scope`,
				path: `workflow.steps.${id}`,
				section: "pipeline",
			});
		}
		seenFallbackIds.add(id);
	}

	if (definition.resume?.stepId) {
		const topLevelIds = new Set([
			...graph.nodes.map((node) => node.id),
			...fallbackTopLevelIds,
		]);
		if (!topLevelIds.has(definition.resume.stepId)) {
			sink.issues.push({
				code: "invalid-resume-step",
				message: `resume.stepId "${definition.resume.stepId}" was not found among top-level workflow steps (${[...topLevelIds].join(", ") || "none"})`,
				path: "resume.stepId",
				section: "pipeline",
			});
		}
	}

	// andCriticLoop checks
	for (const loop of captured.criticLoops) {
		const stepId = typeof loop.id === "string" ? loop.id : "critic-loop";
		const critic = isRecord(loop.critic) ? loop.critic : undefined;
		const writer = isRecord(loop.writer) ? loop.writer : undefined;
		if (!critic) continue;

		const hasMaxIterations =
			typeof loop.maxIterations === "number" &&
			Number.isFinite(loop.maxIterations) &&
			loop.maxIterations > 0;
		const hasBound =
			hasMaxIterations ||
			Boolean(loop.stopOnRepeat) ||
			typeof loop.stopAfterCritic === "function" ||
			typeof loop.stopAfterWriter === "function";
		if (!hasBound) {
			sink.issues.push({
				code: "critic-loop-unbounded",
				message: `andCriticLoop "${stepId}" has a critic but no maxIterations, stopOnRepeat, stopAfterCritic, or stopAfterWriter bound`,
				path: `workflow.steps.${stepId}`,
				section: "pipeline",
			});
		}

		if (writer?.inference && critic.inference) {
			const sameObj = writer.inference === critic.inference;
			const writerSpec = isRecord(writer.inference)
				? specMap.get(writer.inference)?.spec
				: undefined;
			const criticSpec = isRecord(critic.inference)
				? specMap.get(critic.inference)?.spec
				: undefined;
			const writerInst = agentPropsOf(
				writerSpec?.agent ??
					(isRecord(writer.inference) ? writer.inference.agent : undefined),
			).instructions;
			const criticInst = agentPropsOf(
				criticSpec?.agent ??
					(isRecord(critic.inference) ? critic.inference.agent : undefined),
			).instructions;
			if (
				sameObj ||
				(writerInst &&
					criticInst &&
					writerInst !== "<dynamic>" &&
					writerInst === criticInst)
			) {
				sink.warnings.push({
					code: "critic-same-as-writer",
					message: `andCriticLoop "${stepId}" critic uses the same inference or identical agent instructions as writer`,
					path: `workflow.steps.${stepId}.critic`,
					section: "pipeline",
				});
			}
		}
	}

	// andDivergent checks
	for (const divergent of captured.divergents) {
		const stepId =
			typeof divergent.id === "string" ? divergent.id : "divergent";
		const writers =
			typeof divergent.writers === "function"
				? (divergent.writers as (helper: (w: unknown) => unknown) => unknown[])(
						(w) => w,
					)
				: Array.isArray(divergent.writers)
					? divergent.writers
					: [];
		if (writers.length === 0) {
			sink.issues.push({
				code: "divergent-writers-check",
				message: `andDivergent "${stepId}" declares 0 writers`,
				path: `workflow.steps.${stepId}.writers`,
				section: "pipeline",
			});
			continue;
		}
		const seenWriterIds = new Set<string>();
		for (const writer of writers) {
			if (!isRecord(writer) || typeof writer.id !== "string") continue;
			if (seenWriterIds.has(writer.id)) {
				sink.issues.push({
					code: "divergent-writers-check",
					message: `andDivergent "${stepId}" has duplicate writer id "${writer.id}"`,
					path: `workflow.steps.${stepId}.writers`,
					section: "pipeline",
				});
			}
			seenWriterIds.add(writer.id);
		}
		if (writers.length === 1) {
			sink.warnings.push({
				code: "divergent-writers-check",
				message: `andDivergent "${stepId}" declares only 1 writer — no divergence`,
				path: `workflow.steps.${stepId}.writers`,
				section: "pipeline",
			});
		} else {
			const signatures = writers.map((writer) =>
				writerSignature(writer, specMap),
			);
			if (
				signatures[0] !== undefined &&
				signatures.every((sig) => sig === signatures[0])
			) {
				sink.warnings.push({
					code: "divergent-writers-check",
					message: `andDivergent "${stepId}" writers all share identical (model, instructions, prompt)`,
					path: `workflow.steps.${stepId}.writers`,
					section: "pipeline",
				});
			}
		}
	}

	// andMerge checks
	let workflowNeedsEmbedder = false;
	for (const mergeCfg of captured.merges) {
		if (checkMergeFields(mergeCfg, sink)) {
			workflowNeedsEmbedder = true;
		}
	}

	return { workflowNeedsEmbedder };
}

async function validateGolden(
	definition: ProbeDefinition,
	options: ValidateProbeOptions | undefined,
	sink: ValidationSink,
): Promise<void> {
	const goldenBinding = definition.golden;
	const stability = definition.stability;
	if (!goldenBinding || (!stability?.fields && !stability?.compare)) return;

	let compareRules: Record<string, FieldComparison> | undefined;
	try {
		compareRules = resolveCompareRules(stability ?? {});
	} catch {
		return;
	}
	if (!compareRules) return;

	const goldenPath = goldenBinding.file ? "golden.file" : "golden.set";
	const checkItems = (goldenItems: StabilityItem[]): void => {
		if (goldenItems.length === 0) {
			sink.issues.push({
				code: "golden-alignment",
				message: `golden ${goldenBinding.file ? "file" : "set"} resolved to 0 items — golden evaluation would pass vacuously`,
				path: goldenPath,
				section: "golden",
			});
			return;
		}
		const idCounts = new Map<string, number>();
		for (const item of goldenItems) {
			if (!item.id) continue;
			idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
		}
		for (const [id, count] of idCounts) {
			if (count > 1) {
				sink.warnings.push({
					code: "golden-alignment",
					message: `duplicate golden item identity "${id}" appears ${count} times`,
					path: goldenPath,
					section: "golden",
				});
			}
		}
		if (
			stability.partition &&
			!("extract" in stability.partition) &&
			stability.partition.of !== undefined
		) {
			const part = stability.partition as {
				of: string;
				discriminatorField?: string;
			};
			const discField = part.discriminatorField ?? "kind";
			const expectedKind = part.of;
			if (
				!goldenItems.some((item) => item.fields?.[discField] === expectedKind)
			) {
				sink.warnings.push({
					code: "golden-alignment",
					message: `no golden item has ${discField} "${expectedKind}" required by stability.partition.of`,
					path: goldenPath,
					section: "golden",
				});
			}
		}
		for (const issue of goldenAlignmentIssues(
			goldenItems,
			compareRules ?? {},
		)) {
			sink.issues.push({
				code: "golden-alignment",
				message: issue,
				path: goldenPath,
				section: "golden",
			});
		}
	};

	const effectiveBinding =
		goldenBinding.stabilityItemAdapter || !goldenBinding.adapt
			? goldenBinding
			: { ...goldenBinding, stabilityItemAdapter: goldenBinding.adapt };

	if (goldenBinding.file) {
		try {
			const goldenItems = await loadGoldenItems(
				effectiveBinding,
				async () => {
					throw new RuntimeValidationError(
						"set bindings are checked against the live DB",
					);
				},
				stability,
			);
			checkItems(goldenItems);
		} catch (error) {
			sink.issues.push({
				code: "golden-alignment",
				message: `golden file "${goldenBinding.file}" could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
				path: "golden.file",
				section: "golden",
			});
		}
	} else if (goldenBinding.set && options?.loadGoldenSetRows) {
		try {
			const goldenItems = await loadGoldenItems(
				effectiveBinding,
				options.loadGoldenSetRows,
				stability,
			);
			checkItems(goldenItems);
		} catch (error) {
			sink.issues.push({
				code: "golden-alignment",
				message: `golden set "${goldenBinding.set}" could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
				path: "golden.set",
				section: "golden",
			});
		}
	} else if (goldenBinding.set) {
		sink.notes.push(
			`note: golden set binding "${goldenBinding.set}" — alignment is checked against the live DB in the UI/stabilize path`,
		);
	}
}

function validateNoInlineMediaInDurableSchemas(
	definition: ProbeDefinition,
	sink: ValidationSink,
): void {
	const wf = definition.workflow as
		| {
				result?: unknown;
				suspendSchema?: unknown;
				resumeSchema?: unknown;
		  }
		| undefined;
	if (!wf) return;
	const candidates: Array<{ label: string; schema: unknown }> = [
		{ label: "workflow.result", schema: wf.result },
		{ label: "workflow.suspendSchema", schema: wf.suspendSchema },
		{ label: "workflow.resumeSchema", schema: wf.resumeSchema },
	];
	for (const { label, schema } of candidates) {
		if (!schema) continue;
		for (const field of inspectZodMediaFields(schema)) {
			if (field.source === "base64" || field.source === "inline") {
				sink.issues.push({
					code: "output-inline-media-forbidden",
					message: `${label} field "${field.path}" embeds inline binary/base64 media (${field.mediaType}); persist media on disk/blobs and pass mediaPath() or mediaUrl() references instead so durable checkpoints never bloat`,
					path: field.path === "$" ? label : `${label}.${field.path}`,
					section: "pipeline",
				});
			}
		}
	}
}

export interface GoldenSetQueryClient {
	execute(stmt: {
		sql: string;
		args: string[];
	}): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
}

/**
 * Shared read-only SQLite loader for `golden.set` validation across CLI,
 * Studio API, and MCP — guarantees 100% identical Golden-set alignment checks
 * on every surface.
 */
export function createApprovedGoldenSetLoader(
	db: GoldenSetQueryClient,
): NonNullable<ValidateProbeOptions["loadGoldenSetRows"]> {
	return async (setName) => {
		const set = (
			await db.execute({
				sql: `SELECT golden_id FROM golden_sets
				      WHERE name = ? AND status = 'approved'
				      ORDER BY version DESC LIMIT 1`,
				args: [setName],
			})
		).rows[0];
		if (!set) return [];
		const items = await db.execute({
			sql: "SELECT item_key, payload_json FROM golden_items WHERE golden_id = ?",
			args: [String(set.golden_id)],
		});
		return items.rows.map((row) => ({
			item_key: String(row.item_key),
			payload_json: row.payload_json,
		}));
	};
}

export async function validateProbeDefinition(
	definition: ProbeDefinition,
	options?: ValidateProbeOptions,
): Promise<ProbeValidationResult> {
	const sink: ValidationSink = { issues: [], warnings: [], notes: [] };

	const { stabilityNeedsEmbedder } = validateStability(definition, sink);
	validateContentAndEvaluate(definition, sink);
	validateInferences(definition, sink);
	validateNoInlineMediaInDurableSchemas(definition, sink);
	const { workflowNeedsEmbedder } = validateWorkflowAndConfig(
		definition,
		options,
		sink,
	);

	let hasEmbedder = false;
	try {
		hasEmbedder = Boolean(
			projectEmbedderOf(options?.config, definition.stability?.embedder),
		);
	} catch {
		hasEmbedder = false;
	}
	if (!hasEmbedder && (stabilityNeedsEmbedder || workflowNeedsEmbedder)) {
		sink.issues.push({
			code: "missing-embedder-resource",
			message:
				"deferred embeddingMatcher or embedding field requires aqven.config resources.embedder (or stability.embedder) — wire an embedder in aqven.config.ts resources.embedder",
			path: stabilityNeedsEmbedder ? "stability.fields" : "workflow",
			section: stabilityNeedsEmbedder ? "fields" : "pipeline",
		});
	}

	await validateGolden(definition, options, sink);

	return sink;
}
