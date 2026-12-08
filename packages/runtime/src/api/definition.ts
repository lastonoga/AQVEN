import { resolvePolicy } from "@aqven/core";
import {
	type PlatformAgentConfig,
	createWorkflowChain,
	defineInference,
} from "@aqven/patterns";
import {
	type CheckContract,
	type ContentDescriptor,
	type FieldRule,
	type PartitionSpec,
	type ProbeDefinition,
	type StepContract,
	collectLeafContentDescriptors,
} from "@aqven/shared";
/**
 * ProbeDefinition read (backend-gaps #5/#6, owner §8.3/§8.10, R47).
 *
 * Data-first sources, no probe-specific literals:
 *  - fields/rules/partition/identity: the LIVE registry stability spec
 *    (resolveCompareRules + resolveFieldRule) — the persisted definition
 *    snapshot does NOT contain the stability contract yet (gap #5, P2);
 *  - pipeline: persisted content_json.graph nodes + inferences; the LLM
 *    marker/agent link is journal evidence (attempts.stage → agent_name →
 *    inference.agent.name); func-step IO schemas are inferred from the REAL
 *    latest-done-run step bodies (schemaOf, Phase A convention);
 *  - checks: names + details shape from the journal; desc/rule/threshold are
 *    code-only today — each check carries an explicit «not persisted» marker
 *    (the snapshot-incomplete note required by the Phase B brief);
 *  - inputSchema: persisted workflow.input; outputSchema: shape of the REAL
 *    latest result artifact (output schema is not persisted — gap #5).
 */
import type { Client } from "@libsql/client";
import { z } from "zod";
import type { AqvenConfig as ProjectConfig } from "../config";
import {
	type ProbeContractSnapshot,
	identitySourceOf,
	probeContractSnapshot,
} from "../contract-snapshot";
import { serializeWorkflowGraph } from "../graph";
import { decodeStoredBody, storedJson } from "../journal-read/dto";
import type { ProbeDefinition as RuntimeProbeDefinition } from "../runtime";
import {
	projectFieldComparisonDeclaration,
	resolveCompareRules,
	resolveFeatureExtractor,
	resolveFieldRule,
} from "../stability";
import type { FieldComparison, StabilitySpec } from "../stability";
import { embedderModelOf, embedderOf, probeOf } from "./context";
import type { ApiContext } from "./context";
import { goldenBindingOf } from "./golden";
import {
	type PersistedCheckContract,
	enforceSinglePrimaryMetric,
	parseContractChecks,
	parseContractGoldenTargets,
	parseContractMetrics,
	schemaOf,
} from "./journal";

type Row = Record<string, unknown>;

export interface DefinitionSnapshot {
	hash: string;
	version: string;
	createdAt: string;
	content: Record<string, unknown>;
}

export async function latestDefinition(
	client: Client,
	probeId: string,
): Promise<DefinitionSnapshot | null> {
	const row = (
		await client.execute({
			sql: `SELECT hash, version, created_at,
			             CAST(content_json AS BLOB) AS content_json,
			             typeof(content_json) AS content_json_storage
			      FROM definitions WHERE id = ? AND kind = 'probe'
			      ORDER BY created_at DESC LIMIT 1`,
			args: [probeId],
		})
	).rows[0] as unknown as Row | undefined;
	if (!row) return null;
	return {
		hash: String(row.hash),
		version: String(row.version),
		createdAt: String(row.created_at),
		content: storedJson(
			decodeStoredBody(row.content_json, row.content_json_storage),
		) as Record<string, unknown>,
	};
}

/* ---------- field rules (live spec → contract FieldRule) ---------- */

function featureRuleText(type: unknown, threshold: number): string {
	if (typeof type === "function") return `custom fn ≥ ${threshold}`;
	if (type === "exact" || type === "normalized") return String(type);
	if (type === "embedding") return `embedding ≥ ${threshold}`;
	return `set Jaccard ≥ ${threshold}`;
}

function unwrapCombinatorMeta(declaration: unknown): {
	factory?: string;
	options?: Record<string, unknown>;
} {
	if (!declaration || typeof declaration !== "object") return {};
	let current = (declaration as { matcher?: unknown }).matcher;
	while (current && typeof current === "object") {
		const record = current as {
			factory?: unknown;
			options?: unknown;
			children?: unknown;
		};
		const factory =
			typeof record.factory === "string" ? record.factory : undefined;
		if (
			(factory === "by" || factory === "withNullish") &&
			Array.isArray(record.children) &&
			record.children[0]
		) {
			current = record.children[0];
			continue;
		}
		return {
			factory,
			options:
				record.options &&
				typeof record.options === "object" &&
				!Array.isArray(record.options)
					? (record.options as Record<string, unknown>)
					: undefined,
		};
	}
	return {};
}

function combinatorRuleTexts(
	parts: string[],
	declaration: unknown,
	threshold: number,
	embeddingModel?: string | null,
): { rule: string; method: string } {
	const { factory, options } = unwrapCombinatorMeta(declaration);
	const modelLabel = embeddingModel ?? "project config";
	if (factory === "anyOf") {
		return {
			rule: `${parts.join(" OR ")} (disjunctive max)`,
			method: `disjunctive max over branches (score = max); embedding model ${modelLabel}`,
		};
	}
	if (options?.weighted === true) {
		const target = factory === "object" ? "object fields" : "features";
		return {
			rule: `${parts.join(" + ")} (weighted sum ≥ ${threshold})`,
			method: `weighted sum over ${target} (threshold ${threshold}); embedding model ${modelLabel}`,
		};
	}
	if (factory === "object") {
		return {
			rule: `${parts.join(" AND ")} (structural object fields)`,
			method: `structural object fields (AND-gate, score = min); embedding model ${modelLabel}`,
		};
	}
	if (factory === "array") {
		const mode = typeof options?.mode === "string" ? options.mode : "bipartite";
		return {
			rule: `${parts.join(", ")} (array elements, mode=${mode}, ≥ ${threshold})`,
			method: `array elements w/ mode=${mode} (threshold ${threshold}); embedding model ${modelLabel}`,
		};
	}
	return {
		rule: `${parts.join(" AND ")} (AND-gate, veto)`,
		method: `AND-gate over extracted features (score = min); embedding model ${modelLabel}`,
	};
}

/** Human rule/method text for one declared field (mirrors the platform's
 *  fieldRuleText mechanic in lifecycle.ts — derived, never probe-authored). */
export function fieldRuleTexts(
	field: string,
	comparison: FieldComparison,
	embeddingModel?: string | null,
): FieldRule {
	const resolved = resolveFieldRule(comparison);
	if (resolved.type === "features") {
		const features = (resolved.features ?? []).map((feature) => ({
			name: feature.feature,
			threshold: feature.threshold,
		}));
		const parts = (resolved.features ?? []).map((feature) => {
			const extractName = resolveFeatureExtractor(feature.extract).name;
			const label =
				extractName === feature.feature
					? feature.feature
					: `${feature.feature} (${extractName})`;
			return `${label} ${featureRuleText(feature.type, feature.threshold)}`;
		});
		const declaration = projectFieldComparisonDeclaration(comparison);
		const { rule, method } = combinatorRuleTexts(
			parts,
			declaration,
			resolved.threshold,
			embeddingModel,
		);
		return {
			field,
			type: "features",
			threshold: resolved.threshold,
			rule,
			method,
			features,
		};
	}
	if (typeof resolved.type === "function") {
		const name = resolved.type.name || "anonymous";
		return {
			field,
			type: "custom",
			threshold: resolved.threshold,
			rule: `custom fn ${name} ≥ ${resolved.threshold}`,
			method: `custom fn ${name}(a, b) → number`,
		};
	}
	switch (resolved.type) {
		case "exact":
			return {
				field,
				type: "exact",
				threshold: resolved.threshold,
				rule: "exact string equality",
				method: "exact",
			};
		case "normalized":
			return {
				field,
				type: "normalized",
				threshold: resolved.threshold,
				rule: "normalized equality (NFKC + lowercase)",
				method: "normalizeText",
			};
		case "set":
			return {
				field,
				type: "set",
				threshold: resolved.threshold,
				rule: `set Jaccard ≥ ${resolved.threshold}`,
				method: "Jaccard over sets (|A ∩ B| / |A ∪ B|)",
			};
		case "embedding":
			return {
				field,
				type: "embedding",
				threshold: resolved.threshold,
				rule: `embedding ≥ ${resolved.threshold}`,
				method: `cosineKernel (cosine); model ${embeddingModel ?? "project config"}`,
			};
	}
}

export function contentDescriptorsOf(
	outputSchema: unknown,
	definition?: ReturnType<typeof probeOf>,
): Record<string, ContentDescriptor> {
	const out: Record<string, ContentDescriptor> = {};
	const collectFrom = (schema: unknown) => {
		if (!schema || typeof schema !== "object") return;
		for (const [key, desc] of collectLeafContentDescriptors(schema)) {
			if (desc !== "conflict" && !(key in out)) {
				out[key] = desc;
			}
		}
	};
	collectFrom(outputSchema);
	if (Object.keys(out).length === 0 && definition?.workflow?.result) {
		try {
			collectFrom(z.toJSONSchema(definition.workflow.result as z.ZodType));
		} catch {
			/* ignore non-Zod result schemas */
		}
	}
	return out;
}

export function fieldRulesOf(
	spec: StabilitySpec | undefined,
	embeddingModel?: string | null,
	contentByField?: Readonly<Record<string, ContentDescriptor>>,
): FieldRule[] {
	const rules = spec ? resolveCompareRules(spec) : undefined;
	if (!rules) return [];
	return Object.entries(rules).map(([field, comparison]) => {
		const rule = fieldRuleTexts(field, comparison, embeddingModel);
		const content = contentByField?.[field];
		return content ? { ...rule, content } : rule;
	});
}

export { identitySourceOf };

export function resolvedIdentityOf(spec: StabilitySpec | undefined): string {
	if (!spec?.identity) return "join of all fields (runtime default)";
	if (typeof spec.identity === "string") {
		return `normalizeText(String(fields.${spec.identity}))`;
	}
	return "normalizeText(identity(fields))";
}

/** Owner §8.3: the runtime model is a SINGLE partition spec (0…1). A custom
 *  extract cannot be expressed declaratively → null (honest, documented). */
export function partitionSpecOf(
	spec: StabilitySpec | undefined,
): PartitionSpec | null {
	const partition = spec?.partition as
		| {
				of?: string;
				discriminatorField?: string;
				clusterBy: string | readonly string[];
		  }
		| { extract: unknown }
		| undefined;
	if (!partition || "extract" in partition) return null;
	const clusterBy = partition.clusterBy;
	return {
		...(typeof partition.of === "string" ? { of: partition.of } : {}),
		...(typeof partition.discriminatorField === "string"
			? { discriminatorField: partition.discriminatorField }
			: {}),
		clusterBy: typeof clusterBy === "string" ? clusterBy : clusterBy.join(", "),
	};
}

/* ---------- journal evidence for pipeline/checks/schemas ---------- */

interface LatestRunEvidence {
	runId: string;
	steps: Array<{
		stepId: string;
		name: string | null;
		input: unknown;
		output: unknown;
	}>;
	attemptAgents: Map<string, string>;
	result: unknown;
	checks: Array<{ name: string; details: unknown }>;
}

async function latestDoneEvidence(
	client: Client,
	probeId: string,
): Promise<LatestRunEvidence | null> {
	const runRow = (
		await client.execute({
			sql: `SELECT run_id FROM runs WHERE probe_id = ? AND status = 'done'
			      ORDER BY started_at DESC LIMIT 1`,
			args: [probeId],
		})
	).rows[0];
	if (!runRow) return null;
	const runId = String(runRow.run_id);
	const [steps, attempts, artifact, checks] = await Promise.all([
		client.execute({
			sql: `SELECT step_id, CAST(name AS BLOB) AS name, typeof(name) AS name_storage,
			             CAST(input_json AS BLOB) AS input_json, typeof(input_json) AS input_json_storage,
			             CAST(output_json AS BLOB) AS output_json, typeof(output_json) AS output_json_storage
			      FROM steps WHERE run_id = ? ORDER BY started_at, step_row_id`,
			args: [runId],
		}),
		client.execute({
			sql: `SELECT stage, agent_name FROM attempts
			      WHERE run_id = ? AND stage IS NOT NULL AND agent_name IS NOT NULL`,
			args: [runId],
		}),
		client.execute({
			sql: `SELECT CAST(json AS BLOB) AS json, typeof(json) AS json_storage
			      FROM artifacts WHERE run_id = ? AND name = 'result'`,
			args: [runId],
		}),
		client.execute({
			sql: `SELECT name, CAST(details_json AS BLOB) AS details_json,
			             typeof(details_json) AS details_json_storage
			      FROM checks WHERE run_id = ? ORDER BY created_at, check_id`,
			args: [runId],
		}),
	]);
	const attemptAgents = new Map<string, string>();
	for (const row of attempts.rows as unknown as Row[]) {
		attemptAgents.set(String(row.stage), String(row.agent_name));
	}
	const artifactRow = (artifact.rows as unknown as Row[])[0];
	return {
		runId,
		steps: (steps.rows as unknown as Row[]).map((row) => ({
			stepId: String(row.step_id),
			name:
				decodeStoredBody(row.name, row.name_storage) === null
					? null
					: String(decodeStoredBody(row.name, row.name_storage)),
			input: storedJson(
				decodeStoredBody(row.input_json, row.input_json_storage),
			),
			output: storedJson(
				decodeStoredBody(row.output_json, row.output_json_storage),
			),
		})),
		attemptAgents,
		result: artifactRow
			? storedJson(decodeStoredBody(artifactRow.json, artifactRow.json_storage))
			: null,
		checks: (checks.rows as unknown as Row[]).map((row) => ({
			name: String(row.name),
			details: storedJson(
				decodeStoredBody(row.details_json, row.details_json_storage),
			),
		})),
	};
}

const NOT_PERSISTED =
	"Check contract (desc/rule/threshold) is not persisted in the definition snapshot — backend gap #5 (P2). Name and details shape are real journal data; the rule lives in probe code (live registry).";

/** B-read (gap #5): checks info from the persisted contract snapshot. The
 *  journal evidence contributes the real per-run details keys; desc/rule/
 *  threshold come from the declaration captured at registration. Without a
 *  contract (pre-migration hash) the honest «not persisted» marker stays. */
function checkContractsOf(
	evidence: LatestRunEvidence | null,
	checks: readonly PersistedCheckContract[],
): CheckContract[] {
	const detailsKeys = (name: string): string => {
		const check = evidence?.checks.find((c) => c.name === name);
		const keys =
			check?.details && typeof check.details === "object"
				? Object.keys(check.details as object).join(", ")
				: "";
		return keys;
	};
	if (checks.length > 0) {
		return checks.map((check) => ({
			name: check.name,
			desc: check.desc ?? "",
			rule: check.rule ?? "",
			threshold: check.threshold ?? "",
			details: detailsKeys(check.name),
		}));
	}
	if (!evidence || evidence.checks.length === 0) return [];
	return evidence.checks.map((check) => ({
		name: check.name,
		desc: NOT_PERSISTED,
		rule: "not persisted (probe code)",
		threshold: "not persisted (probe code)",
		details: detailsKeys(check.name),
	}));
}

/* ---------- persisted contract → contract DTOs (B-read, gap #5) ---------- */

/** FieldRule[] from the persisted contract fields (historical hash renders its
 *  own rules without the live registry). Mirrors fieldRuleTexts' derived text;
 *  thresholds are the persisted resolved values (single source at capture). */
export function fieldRulesFromContract(
	fields: NonNullable<ProbeContractSnapshot["stability"]>["fields"],
	embeddingModel?: string | null,
	contentByField?: Readonly<Record<string, ContentDescriptor>>,
): FieldRule[] {
	return fields.map((field) => {
		const persistedContent = (field as { content?: ContentDescriptor }).content;
		const content = persistedContent ?? contentByField?.[field.field];
		const withContent = (rule: FieldRule): FieldRule =>
			content ? { ...rule, content } : rule;
		if (field.type === "features") {
			const features = (field.features ?? []).map((feature) => ({
				name: feature.name,
				threshold: feature.threshold,
			}));
			const parts = (field.features ?? []).map((feature) => {
				const label =
					feature.extract === feature.name
						? feature.name
						: `${feature.name} (${feature.extract})`;
				return `${label} ${featureRuleText(feature.type, feature.threshold)}`;
			});
			const { rule, method } = combinatorRuleTexts(
				parts,
				field.declaration,
				field.threshold,
				embeddingModel,
			);
			return withContent({
				field: field.field,
				type: "features",
				threshold: field.threshold,
				rule,
				method,
				features,
			});
		}
		if (field.type === "custom") {
			return withContent({
				field: field.field,
				type: "custom",
				threshold: field.threshold,
				rule: `custom fn ≥ ${field.threshold}`,
				method: "custom fn(a, b) → number",
			});
		}
		const base = { field: field.field, threshold: field.threshold };
		switch (field.type) {
			case "exact":
				return withContent({
					...base,
					type: "exact",
					rule: "exact string equality",
					method: "exact",
				});
			case "normalized":
				return withContent({
					...base,
					type: "normalized",
					rule: "normalized equality (NFKC + lowercase)",
					method: "normalizeText",
				});
			case "set":
				return withContent({
					...base,
					type: "set",
					rule: `set Jaccard ≥ ${field.threshold}`,
					method: "Jaccard over sets (|A ∩ B| / |A ∪ B|)",
				});
			case "embedding":
				return withContent({
					...base,
					type: "embedding",
					rule: `embedding ≥ ${field.threshold}`,
					method: `cosineKernel (cosine); model ${embeddingModel ?? "project config"}`,
				});
			default:
				return withContent({
					...base,
					type: field.type,
					rule: `${field.type} ≥ ${field.threshold}`,
					method: field.type,
				});
		}
	});
}

/** PartitionSpec (0…1) from the persisted contract; custom extract → null. */
export function partitionFromContract(
	stability: ProbeContractSnapshot["stability"],
): PartitionSpec | null {
	const partition = stability?.partition as
		| {
				of?: string;
				discriminatorField?: string;
				clusterBy: string | readonly string[];
		  }
		| { custom: true }
		| null
		| undefined;
	if (!partition || "custom" in partition) return null;
	const clusterBy = partition.clusterBy;
	return {
		...(typeof partition.of === "string" ? { of: partition.of } : {}),
		...(typeof partition.discriminatorField === "string"
			? { discriminatorField: partition.discriminatorField }
			: {}),
		clusterBy: typeof clusterBy === "string" ? clusterBy : clusterBy.join(", "),
	};
}

type SerializedGraphNode = {
	id?: unknown;
	type?: unknown;
	pattern?: unknown;
	purpose?: unknown;
	parentStepId?: unknown;
	llm?: unknown;
	inference?: unknown;
	children?: unknown;
};

const COMPOSITE_HELPER_RE = /^(.+)-(initial|finalize|result|prepare)$/;

function isCompositeGraphNode(
	node: SerializedGraphNode,
	referencedParentIds: Set<string>,
): boolean {
	const id = typeof node.id === "string" ? node.id : "";
	if (id && referencedParentIds.has(id)) return true;
	if (Array.isArray(node.children) && node.children.length > 0) return true;
	const pattern = typeof node.pattern === "string" ? node.pattern : "";
	const type = typeof node.type === "string" ? node.type : "";
	return (
		pattern === "merge" ||
		pattern === "diverge" ||
		pattern === "critic-loop" ||
		type === "parallel-all" ||
		type === "parallel-race" ||
		type === "loop" ||
		type === "foreach"
	);
}

function foldGraphNodes(nodes: SerializedGraphNode[]): SerializedGraphNode[] {
	const indexById = new Map<string, number>();
	nodes.forEach((node, index) => {
		if (typeof node.id === "string" && node.id.length > 0) {
			indexById.set(node.id, index);
		}
	});
	const referencedParentIds = new Set<string>();
	for (const node of nodes) {
		const id = typeof node.id === "string" ? node.id : "";
		if (
			typeof node.parentStepId === "string" &&
			node.parentStepId !== id &&
			indexById.has(node.parentStepId)
		) {
			referencedParentIds.add(node.parentStepId);
		}
	}
	const compositeIds = new Set<string>();
	for (const node of nodes) {
		if (
			typeof node.id === "string" &&
			node.id.length > 0 &&
			isCompositeGraphNode(node, referencedParentIds)
		) {
			compositeIds.add(node.id);
		}
	}

	const targetParentOf = new Map<number, string>();
	nodes.forEach((node, index) => {
		const id = typeof node.id === "string" ? node.id : "";
		if (!id) return;
		if (
			typeof node.parentStepId === "string" &&
			node.parentStepId !== id &&
			indexById.has(node.parentStepId)
		) {
			targetParentOf.set(index, node.parentStepId);
			return;
		}
		const match = COMPOSITE_HELPER_RE.exec(id);
		if (!match) return;
		const candidate = match[1] ?? "";
		const suffix = match[2] ?? "";
		const parentIndex = indexById.get(candidate);
		if (parentIndex === undefined || parentIndex === index) return;
		const adjacent =
			suffix === "prepare" || suffix === "initial"
				? parentIndex === index + 1
				: parentIndex === index - 1;
		if (compositeIds.has(candidate) || adjacent) {
			targetParentOf.set(index, candidate);
		}
	});

	// Break cycles before folding so malformed graphs remain safe.
	for (const [index] of targetParentOf) {
		const seen = new Set<number>([index]);
		let cursor = targetParentOf.get(index);
		while (cursor !== undefined) {
			const parentIndex = indexById.get(cursor);
			if (parentIndex === undefined) break;
			if (seen.has(parentIndex)) {
				targetParentOf.delete(index);
				break;
			}
			seen.add(parentIndex);
			cursor = targetParentOf.get(parentIndex);
		}
	}

	const foldedByParent = new Map<
		string,
		Array<{ index: number; node: SerializedGraphNode }>
	>();
	nodes.forEach((node, index) => {
		const parentId = targetParentOf.get(index);
		if (!parentId) return;
		const list = foldedByParent.get(parentId) ?? [];
		list.push({ index, node });
		foldedByParent.set(parentId, list);
	});

	const buildNode = (
		node: SerializedGraphNode,
		index: number,
	): SerializedGraphNode => {
		const id = typeof node.id === "string" ? node.id : "";
		const existingRaw = Array.isArray(node.children)
			? (node.children as SerializedGraphNode[])
			: [];
		// Older DB snapshots recorded VoltAgent createLoopStep's trailing duplicate of the first loop step.
		const existing =
			(node.type === "loop" || node.pattern === "critic-loop") &&
			existingRaw.length >= 2 &&
			String(existingRaw[existingRaw.length - 1]?.id ?? "") ===
				String(existingRaw[0]?.id ?? "")
				? existingRaw.slice(0, -1)
				: existingRaw;
		const folded = id ? (foldedByParent.get(id) ?? []) : [];
		const pre: SerializedGraphNode[] = [];
		const mid: SerializedGraphNode[] = [];
		const post: SerializedGraphNode[] = [];
		for (const entry of folded) {
			const childId = typeof entry.node.id === "string" ? entry.node.id : "";
			if (childId.endsWith("-prepare") || childId.endsWith("-initial")) {
				pre.push(entry.node);
			} else if (childId.endsWith("-result") || childId.endsWith("-finalize")) {
				post.push(entry.node);
			} else if (entry.index < index) {
				pre.push(entry.node);
			} else {
				mid.push(entry.node);
			}
		}
		const merged = [...pre, ...existing, ...mid, ...post];
		if (merged.length === 0) {
			if (Array.isArray(node.children)) {
				const { children: _ignored, ...rest } = node;
				return rest;
			}
			return node;
		}
		return {
			...node,
			children: foldGraphNodes(merged),
		};
	};

	const out: SerializedGraphNode[] = [];
	nodes.forEach((node, index) => {
		if (targetParentOf.has(index)) return;
		out.push(buildNode(node, index));
	});
	return out;
}

type SerializedInferenceRecord = {
	id?: unknown;
	name?: unknown;
	agent?: { name?: unknown; model?: unknown };
	prompt?: { template?: unknown };
	allowedSets?: unknown;
	validators?: unknown;
	input?: unknown;
	inputSchema?: unknown;
	output?: unknown;
	outputSchema?: unknown;
};

function validatorLabelsOf(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const labels = raw
		.map((entry) => {
			if (typeof entry === "string" && entry.length > 0) return entry;
			if (!entry || typeof entry !== "object") return undefined;
			const record = entry as { kind?: unknown; universe?: unknown };
			const kind =
				typeof record.kind === "string" && record.kind.length > 0
					? record.kind
					: "custom";
			return typeof record.universe === "string" && record.universe.length > 0
				? `${kind}(${record.universe})`
				: kind;
		})
		.filter((label): label is string => Boolean(label));
	return labels.length > 0 ? labels : undefined;
}

const MULTI_AGENT_ORCHESTRATOR_PATTERNS = new Set([
	"diverge",
	"parallel-all",
	"parallel-race",
	"critic-loop",
	"loop",
]);

function livePipelineContentOf(
	probe: RuntimeProbeDefinition | undefined,
	projectConfig: ProjectConfig | undefined,
	fallbackContent: Record<string, unknown>,
): Record<string, unknown> {
	if (!probe || (!probe.workflow && !probe.build && !probe.customGraph)) {
		return fallbackContent;
	}
	try {
		if (probe.customGraph) {
			return { ...fallbackContent, graph: probe.customGraph };
		}
		const stubAgentFor = (cfg: PlatformAgentConfig) =>
			({
				id: cfg.name,
				name: cfg.name,
				model: cfg.model,
				generateText: async () => ({ output: null }),
			}) as never;
		const dryResources = {
			embedder: async (texts: string[]) => texts.map(() => [0]),
		};
		const rawInferences = {
			...(probe.workflow?.inferences ?? {}),
			...(probe.inferences ?? {}),
		};
		const builtInferences = Object.fromEntries(
			Object.entries(rawInferences).map(([key, spec]) => [
				key,
				defineInference({ agent: stubAgentFor }, spec as never),
			]),
		);
		const rawCfg: Record<string, unknown> = {
			...(projectConfig?.config ?? {}),
			...(projectConfig?.probes?.[probe.id] ?? {}),
		};
		let resolvedCfg: Record<string, unknown> = rawCfg;
		if (
			probe.workflow?.config &&
			typeof probe.workflow.config.safeParse === "function"
		) {
			const parsed = probe.workflow.config.safeParse(rawCfg);
			if (parsed.success && parsed.data && typeof parsed.data === "object") {
				resolvedCfg = parsed.data as Record<string, unknown>;
			} else {
				const emptyParsed = probe.workflow.config.safeParse({});
				if (
					emptyParsed.success &&
					emptyParsed.data &&
					typeof emptyParsed.data === "object"
				) {
					resolvedCfg = emptyParsed.data as Record<string, unknown>;
				}
			}
		}
		const chain = probe.workflow
			? probe.workflow.build(builtInferences as never, {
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
						dryResources,
					),
					resources: dryResources,
					config: resolvedCfg as never,
					stability: resolvedCfg as never,
				})
			: probe.build?.({
					agent: stubAgentFor,
					inferences: builtInferences,
					policy: resolvePolicy({}),
				});
		if (!chain) return fallbackContent;
		const graph = serializeWorkflowGraph(chain as never);
		return {
			...fallbackContent,
			graph,
		};
	} catch {
		return fallbackContent;
	}
}

function pipelineOf(
	content: Record<string, unknown>,
	evidence: LatestRunEvidence | null,
): StepContract[] {
	const graph = content.graph as { nodes?: SerializedGraphNode[] } | undefined;
	const nodes = foldGraphNodes(graph?.nodes ?? []);
	const inferences = (content.inferences ?? []) as SerializedInferenceRecord[];

	const mapNode = (node: SerializedGraphNode): StepContract => {
		const id = String(node.id ?? "");
		const pattern = String(node.pattern ?? "func");
		const hasChildren =
			Array.isArray(node.children) && node.children.length > 0;
		const isMultiAgentOrchestrator =
			hasChildren && MULTI_AGENT_ORCHESTRATOR_PATTERNS.has(pattern);
		const stepEvidence = evidence?.steps.find((s) => s.stepId === id);
		const nodeInference =
			node.inference &&
			typeof node.inference === "object" &&
			!Array.isArray(node.inference)
				? (node.inference as SerializedInferenceRecord)
				: undefined;
		const nodeAgentName =
			typeof nodeInference?.agent?.name === "string" &&
			nodeInference.agent.name.length > 0
				? nodeInference.agent.name
				: undefined;
		const evidenceAgentName = isMultiAgentOrchestrator
			? undefined
			: evidence?.attemptAgents.get(id);
		const primaryAgentName = nodeAgentName ?? evidenceAgentName;
		const matchedInference =
			typeof nodeInference?.id === "string"
				? inferences.find(
						(inf) =>
							String(inf.name ?? "") === String(nodeInference.id) ||
							String(inf.id ?? "") === String(nodeInference.id),
					)
				: primaryAgentName
					? inferences.find(
							(inf) => String(inf.agent?.name ?? "") === primaryAgentName,
						)
					: undefined;
		const matchedAgentName =
			typeof matchedInference?.agent?.name === "string" &&
			matchedInference.agent.name.length > 0
				? matchedInference.agent.name
				: undefined;
		const agentName = primaryAgentName ?? matchedAgentName;
		const prompt =
			typeof nodeInference?.prompt?.template === "string"
				? nodeInference.prompt.template
				: typeof matchedInference?.prompt?.template === "string"
					? matchedInference.prompt.template
					: undefined;
		const allowedSets = Array.isArray(nodeInference?.allowedSets)
			? nodeInference.allowedSets.map(String)
			: Array.isArray(matchedInference?.allowedSets)
				? matchedInference.allowedSets.map(String)
				: undefined;
		const validators =
			validatorLabelsOf(nodeInference?.validators) ??
			validatorLabelsOf(matchedInference?.validators);
		const inputSchema =
			nodeInference?.inputSchema !== undefined
				? nodeInference.inputSchema
				: matchedInference?.input !== undefined
					? matchedInference.input
					: stepEvidence
						? schemaOf(stepEvidence.input)
						: null;
		const outputSchema =
			nodeInference?.outputSchema !== undefined
				? nodeInference.outputSchema
				: matchedInference?.output !== undefined
					? matchedInference.output
					: stepEvidence
						? schemaOf(stepEvidence.output)
						: null;
		const purpose =
			(typeof node.purpose === "string" && node.purpose) ||
			stepEvidence?.name ||
			id;
		const children =
			Array.isArray(node.children) && node.children.length > 0
				? (node.children as SerializedGraphNode[]).map(mapNode)
				: undefined;
		const hasLlmChild = children?.some((child) => child.llm === true) ?? false;
		const isLlm =
			node.llm === true ||
			nodeInference !== undefined ||
			agentName !== undefined ||
			matchedInference !== undefined ||
			hasLlmChild;

		return {
			id,
			pattern,
			purpose,
			...(isLlm ? { llm: true } : {}),
			...(agentName ? { agent: agentName } : {}),
			...(prompt !== undefined ? { prompt } : {}),
			...(allowedSets !== undefined ? { allowedSets } : {}),
			...(validators !== undefined ? { validators } : {}),
			inputSchema,
			outputSchema,
			...(children !== undefined ? { children } : {}),
		};
	};

	return nodes.map(mapNode);
}

/* ---------- the endpoint builder ---------- */

export async function probeDefinitionOf(
	ctx: ApiContext,
	probeId: string,
): Promise<ProbeDefinition | null> {
	const definition = probeOf(ctx, probeId);
	const snapshot = await latestDefinition(ctx.client, probeId);
	if (!definition && !snapshot) return null;
	const spec = definition?.stability;
	const embeddingModel = embedderModelOf(embedderOf(ctx, definition));
	const evidence = await latestDoneEvidence(ctx.client, probeId);
	const content = snapshot?.content ?? {};
	const workflow = content.workflow as { input?: unknown } | undefined;
	// B-read (gap #5): the persisted computational contract is the source for
	// historical hashes; the live registry spec is the fallback for snapshots
	// registered before the contract existed (honest, never fabricated).
	const contract = content.contract as ProbeContractSnapshot | undefined;
	const contractStability = contract?.stability ?? null;
	const outputSchema =
		contract?.outputSchema !== undefined
			? contract.outputSchema
			: evidence?.result != null
				? schemaOf(evidence.result)
				: null;
	const contentByField = contentDescriptorsOf(outputSchema, definition);
	const fields = contractStability
		? fieldRulesFromContract(
				contractStability.fields,
				embeddingModel,
				contentByField,
			)
		: fieldRulesOf(spec, embeddingModel, contentByField);
	const liveSnapshot = definition
		? probeContractSnapshot(definition)
		: undefined;
	const golden = await goldenBindingOf(ctx, probeId);
	const hasDeclarativeLiveMetrics =
		definition !== undefined &&
		((typeof definition.evaluate === "function" &&
			"components" in definition.evaluate) ||
			definition.contractMeta?.metrics !== undefined);
	const metrics = enforceSinglePrimaryMetric(
		hasDeclarativeLiveMetrics
			? (liveSnapshot?.metrics ?? [])
			: parseContractMetrics(content),
	);
	const hasDeclarativeLiveChecks =
		definition !== undefined &&
		((typeof definition.evaluate === "function" &&
			"components" in definition.evaluate) ||
			definition.contractMeta?.checks !== undefined);
	const declaredChecks = hasDeclarativeLiveChecks
		? (liveSnapshot?.checks ?? [])
		: parseContractChecks(content);
	const goldenTargets =
		parseContractGoldenTargets(content) ??
		liveSnapshot?.goldenTargets ??
		golden.targets;
	const identitySource = contract?.identitySource ?? identitySourceOf(spec);
	const pipelineContent = livePipelineContentOf(
		definition,
		ctx.config,
		content,
	);
	return {
		fields,
		resolvedIdentity: contract?.resolvedIdentity ?? resolvedIdentityOf(spec),
		...(identitySource !== undefined ? { identitySource } : {}),
		pipeline: pipelineOf(pipelineContent, evidence),
		partition: contract
			? partitionFromContract(contractStability)
			: partitionSpecOf(spec),
		checks: checkContractsOf(evidence, declaredChecks),
		...(metrics.length > 0 ? { metrics } : {}),
		golden,
		...(goldenTargets ? { goldenTargets } : {}),
		...(Object.keys(contentByField).length > 0
			? { itemContent: contentByField }
			: {}),
		inputSchema: workflow?.input ?? liveSnapshot?.inputSchema ?? null,
		outputSchema,
	};
}
