/**
 * Declarative probe contract → definition snapshot (owner §8.10, P2 gap #5).
 *
 * registerDefinition persists content_json; without the computational
 * contract a historical hash cannot render its own form (fields/rules/
 * thresholds/features, partition, golden binding, checks, metrics, resolved
 * identity, output schema). This module serializes the DECLARATION — never
 * display metadata (owner §8.10: no label/description/unit/order; data-first
 * EN names). Functions are captured as source text (honest code snapshot for
 * version diffs), resolved thresholds come from the single source of truth
 * (resolveFieldRule — never hardcoded here).
 */
import { z } from "zod";
import type { EvaluateComponents } from "./components";
import { componentName } from "./components";
import type { ProbeDefinition } from "./runtime";
import {
	type FieldComparison,
	type StabilitySpec,
	isSyntheticRuleDisplay,
	projectFieldComparisonDeclaration,
	resolveCompareRules,
	resolveFeatureExtractor,
	resolveFieldRule,
} from "./stability";

export interface ContractFieldFeature {
	name: string;
	extract: string;
	type: string;
	threshold: number;
	/** Custom extractor function source (built-in names stay names). */
	extractSource?: string;
	/** Honest canonical form for a factory feature that is not legacy-equivalent. */
	declaration?: unknown;
}

export interface ContractFieldRule {
	field: string;
	type: string;
	threshold: number;
	features?: ContractFieldFeature[];
	/** Custom comparison function source (type "custom"). */
	source?: string;
	/** Honest canonical form for a factory rule that is not legacy-equivalent. */
	declaration?: unknown;
}

export interface ContractCheck {
	name: string;
	desc?: string;
	rule?: string;
	threshold?: string;
}

export interface ContractMetric {
	name: string;
	primary?: boolean;
}

export interface ProbeContractSnapshot {
	stability: {
		fields: ContractFieldRule[];
		/** items() source — the itemizer is code; captured for version diffs. */
		itemsSource?: string;
		identity: string;
		/** Single partition spec (0…1, owner §8.3); custom extract keeps its
		 * declaration + source, never a fabricated declarative form. */
		partition:
			| { of: string; clusterBy: string | readonly string[] }
			| { custom: true; declaration?: unknown; extractSource: string }
			| null;
		/** Custom match/kernel source when declared (escape hatches). */
		matchSource?: string;
		kernelSource?: string;
	} | null;
	golden: {
		file?: string;
		set?: string;
		adapterSource?: string;
	} | null;
	checks: ContractCheck[];
	metrics: ContractMetric[];
	resolvedIdentity: string;
	outputSchema?: unknown;
}

function fieldTypeText(type: unknown): string {
	return typeof type === "function" ? "custom" : String(type);
}

function canonicalFactoryDeclaration(
	value: unknown,
): Record<string, unknown> | undefined {
	return typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		(value as { type?: unknown }).type === "factory"
		? (value as Record<string, unknown>)
		: undefined;
}

function contractFieldRule(
	field: string,
	comparison: FieldComparison,
): ContractFieldRule {
	const declaration = projectFieldComparisonDeclaration(comparison);
	const resolved = resolveFieldRule(comparison);
	const base: ContractFieldRule = {
		field,
		type: fieldTypeText(resolved.type),
		threshold: resolved.threshold,
	};
	const factoryDeclaration = canonicalFactoryDeclaration(declaration);
	if (factoryDeclaration) base.declaration = factoryDeclaration;
	if (
		typeof resolved.type === "function" &&
		!factoryDeclaration &&
		!isSyntheticRuleDisplay(resolved.type)
	) {
		base.source = resolved.type.toString();
	}
	if (resolved.features) {
		const projectedFeatures =
			typeof declaration === "object" &&
			declaration !== null &&
			"features" in declaration &&
			typeof declaration.features === "object" &&
			declaration.features !== null
				? (declaration.features as Record<string, unknown>)
				: undefined;
		base.features = resolved.features.map((feature) => {
			const extractName = resolveFeatureExtractor(feature.extract).name;
			const rawProjectedFeature =
				projectedFeatures && Object.hasOwn(projectedFeatures, feature.feature)
					? projectedFeatures[feature.feature]
					: undefined;
			const featureDeclaration =
				canonicalFactoryDeclaration(rawProjectedFeature);
			return {
				name: feature.feature,
				extract: extractName,
				type: fieldTypeText(feature.type),
				threshold: feature.threshold,
				...(typeof feature.extract === "function" &&
				!isSyntheticRuleDisplay(feature.extract)
					? { extractSource: feature.extract.toString() }
					: {}),
				...(typeof feature.type === "function" &&
				!factoryDeclaration &&
				!featureDeclaration &&
				!isSyntheticRuleDisplay(feature.type)
					? { source: feature.type.toString() }
					: {}),
				...(featureDeclaration ? { declaration: featureDeclaration } : {}),
			} as ContractFieldFeature;
		});
	}
	return base;
}

/** The runtime-resolved identity description — mirrors toStabilityItem's
 * default (join of ALL fields, stability.ts), never the UI's old
 * «first exact field» heuristic. */
export function resolvedIdentityOf(spec: StabilitySpec | undefined): string {
	if (!spec?.identity) return "join of all fields (runtime default)";
	if (typeof spec.identity === "string") {
		return `normalizeText(String(fields.${spec.identity}))`;
	}
	return "normalizeText(identity(fields))";
}

function contractPartition(spec: StabilitySpec | undefined) {
	const partition = spec?.partition;
	if (!partition) return null;
	if ("extract" in partition) {
		return {
			custom: true as const,
			...(partition.declaration !== undefined
				? { declaration: partition.declaration }
				: {}),
			extractSource: partition.extract.toString(),
		};
	}
	return { of: partition.of, clusterBy: partition.clusterBy };
}

function componentsOf(probe: ProbeDefinition): EvaluateComponents | undefined {
	const evaluate = probe.evaluate as
		| (typeof probe.evaluate & { components?: EvaluateComponents })
		| undefined;
	return evaluate?.components;
}

/** Serialize the probe's computational contract for definitions.content_json.
 * Best-effort like summarizeProbeDefinition: a serialization failure must not
 * break registration — the snapshot then honestly lacks the contract. */
export function probeContractSnapshot(
	probe: ProbeDefinition,
): ProbeContractSnapshot | undefined {
	try {
		const spec = probe.stability;
		const rules = spec ? resolveCompareRules(spec) : undefined;
		const components = componentsOf(probe);
		const metaChecks = probe.contractMeta?.checks ?? [];
		const metaMetrics = probe.contractMeta?.metrics ?? [];
		const checks: ContractCheck[] = (components?.checks ?? []).map(
			(entry, index) => {
				const named =
					typeof entry === "function"
						? undefined
						: (entry as {
								name: string;
								desc?: string;
								rule?: string;
								threshold?: string;
							});
				const name = componentName(entry, `custom-check-${index + 1}`);
				// Hash-safe sidecar declaration fills metadata the inline
				// NamedComponent omitted (owner @580); inline wins when present.
				const sidecar = metaChecks.find((c) => c.name === name);
				const desc = named?.desc ?? sidecar?.desc;
				const rule = named?.rule ?? sidecar?.rule;
				const threshold = named?.threshold ?? sidecar?.threshold;
				return {
					name,
					...(desc !== undefined ? { desc } : {}),
					...(rule !== undefined ? { rule } : {}),
					...(threshold !== undefined ? { threshold } : {}),
				};
			},
		);
		const metrics: ContractMetric[] = (components?.metrics ?? []).map(
			(entry, index) => {
				const named =
					typeof entry === "function"
						? undefined
						: (entry as { name: string; primary?: boolean });
				const name = componentName(entry, `custom-metric-${index + 1}`);
				const sidecar = metaMetrics.find((m) => m.name === name);
				const primary = named?.primary ?? sidecar?.primary;
				return {
					name,
					...(primary === true ? { primary: true } : {}),
				};
			},
		);
		const outputSchema = ((): unknown => {
			const result = probe.workflow?.result;
			if (!result) return undefined;
			try {
				return z.toJSONSchema(result as z.ZodType);
			} catch {
				return undefined;
			}
		})();
		return {
			stability: spec
				? {
						fields: Object.entries(rules ?? {}).map(([field, comparison]) =>
							contractFieldRule(field, comparison),
						),
						itemsSource: spec.items.toString(),
						identity: resolvedIdentityOf(spec),
						partition: contractPartition(spec),
						...(spec.match ? { matchSource: spec.match.toString() } : {}),
						...(spec.kernel && typeof spec.kernel === "function"
							? { kernelSource: spec.kernel.toString() }
							: {}),
					}
				: null,
			golden: probe.golden
				? {
						...(probe.golden.file ? { file: probe.golden.file } : {}),
						...(probe.golden.set ? { set: probe.golden.set } : {}),
						...(probe.golden.stabilityItemAdapter
							? {
									adapterSource: probe.golden.stabilityItemAdapter.toString(),
								}
							: {}),
					}
				: null,
			checks,
			metrics,
			resolvedIdentity: resolvedIdentityOf(spec),
			...(outputSchema !== undefined ? { outputSchema } : {}),
		};
	} catch {
		return undefined;
	}
}
