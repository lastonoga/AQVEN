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
import {
	type FactoryDescriptor,
	factoryProvenance,
	isFactoryMatcher,
} from "@aqven/matching";
import {
	type ContentDescriptor,
	type GoldenTargets,
	type MetricKind,
	type MetricPolarity,
	type MetricTarget,
	type MetricUnit,
	collectLeafContentDescriptors,
	extractContentDescriptor,
	resolveSchemaNodeAtPath,
} from "@aqven/shared";
import { z } from "zod";
import type { EvaluateComponents } from "./components";
import { componentName } from "./components";
import { formatCallbackExpr, isAutoDerivedField } from "./expr-format";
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
	/** Multimodal content descriptor inherited from Zod schemas. */
	content?: ContentDescriptor;
}

export interface ContractCheck {
	name: string;
	desc?: string;
	rule?: string;
	threshold?: string;
}

export interface ContractMetric {
	name: string;
	desc?: string;
	formula?: string;
	kind?: MetricKind;
	unit?: MetricUnit | (string & {});
	polarity?: MetricPolarity;
	target?: number | MetricTarget;
	primary?: boolean;
	headlineKey?: string;
}

export interface ProbeContractSnapshot {
	stability: {
		fields: ContractFieldRule[];
		/** items() source — the itemizer is code; captured for version diffs. */
		itemsSource?: string;
		identity: string;
		identitySource?: string;
		/** Single partition spec (0…1, owner §8.3); custom extract keeps its
		 * declaration + source, never a fabricated declarative form. */
		partition:
			| {
					of?: string;
					discriminatorField?: string;
					clusterBy: string | readonly string[];
			  }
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
		targets?: GoldenTargets;
	} | null;
	goldenTargets?: GoldenTargets;
	checks: ContractCheck[];
	metrics: ContractMetric[];
	resolvedIdentity: string;
	identitySource?: string;
	itemContent?: Record<string, ContentDescriptor>;
	inputSchema?: unknown;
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

function projectFallbackDescriptor(
	descriptor: FactoryDescriptor,
	seen = new Set<object>(),
): Record<string, unknown> {
	if (seen.has(descriptor)) return { factory: descriptor.factory, options: {} };
	seen.add(descriptor);
	try {
		const options = Object.fromEntries(
			Object.entries(descriptor.options).filter(
				([, value]) =>
					typeof value === "string" ||
					typeof value === "boolean" ||
					(typeof value === "number" && Number.isFinite(value)),
			),
		);
		let children: unknown;
		if (Array.isArray(descriptor.children)) {
			children = descriptor.children.map((child) =>
				projectFallbackDescriptor(child, seen),
			);
		} else if (descriptor.children && typeof descriptor.children === "object") {
			children = Object.fromEntries(
				Object.entries(descriptor.children).map(([k, child]) => [
					k,
					projectFallbackDescriptor(child, seen),
				]),
			);
		}
		let entries: unknown;
		if (Array.isArray(descriptor.entries)) {
			entries = descriptor.entries.map((entry) => ({
				key: entry.key,
				...(entry.weight !== undefined ? { weight: entry.weight } : {}),
				...(entry.descriptor
					? { descriptor: projectFallbackDescriptor(entry.descriptor, seen) }
					: {}),
			}));
		}
		return {
			factory: descriptor.factory,
			options,
			...(descriptor.thresholdExplicit !== undefined
				? { thresholdExplicit: descriptor.thresholdExplicit }
				: {}),
			...(children !== undefined ? { children } : {}),
			...(entries !== undefined ? { entries } : {}),
		};
	} finally {
		seen.delete(descriptor);
	}
}

function safeProjectFieldDeclaration(comparison: FieldComparison): unknown {
	try {
		return projectFieldComparisonDeclaration(comparison);
	} catch (err) {
		const matcher = isFactoryMatcher(comparison)
			? comparison
			: comparison &&
					typeof comparison === "object" &&
					"matcher" in comparison &&
					isFactoryMatcher((comparison as { matcher?: unknown }).matcher)
				? (comparison as { matcher: unknown }).matcher
				: undefined;
		const provenance = matcher ? factoryProvenance(matcher) : undefined;
		if (!provenance) throw err;
		const wrapper =
			comparison && typeof comparison === "object" && "matcher" in comparison
				? (comparison as {
						select?: (...args: never[]) => unknown;
						extractor?: unknown;
						threshold?: number;
					})
				: undefined;
		const extractorProv = wrapper?.extractor
			? factoryProvenance(wrapper.extractor)
			: undefined;
		return {
			type: "factory",
			matcher: projectFallbackDescriptor(provenance),
			...(typeof wrapper?.select === "function"
				? { selectSource: wrapper.select.toString() }
				: {}),
			...(extractorProv
				? { extractor: projectFallbackDescriptor(extractorProv) }
				: {}),
			...(typeof wrapper?.threshold === "number"
				? { threshold: wrapper.threshold }
				: {}),
		};
	}
}

function contractFieldRule(
	field: string,
	comparison: FieldComparison,
): ContractFieldRule {
	const declaration = safeProjectFieldDeclaration(comparison);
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

export function identitySourceOf(
	spec: StabilitySpec | undefined,
): string | undefined {
	if (!spec?.identity) return undefined;
	if (typeof spec.identity === "string") {
		return `fields.${spec.identity}`;
	}
	return formatCallbackExpr(spec.identity as (...args: never[]) => unknown);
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
	const declarative = partition as {
		of?: string;
		discriminatorField?: string;
		clusterBy: string | readonly string[];
	};
	return {
		...(declarative.of !== undefined ? { of: declarative.of } : {}),
		...(declarative.discriminatorField !== undefined
			? { discriminatorField: declarative.discriminatorField }
			: {}),
		clusterBy: declarative.clusterBy,
	};
}

function safeJsonSchema(schema: unknown): unknown {
	if (!schema) return undefined;
	try {
		return z.toJSONSchema(schema as z.ZodType);
	} catch {
		return undefined;
	}
}

function collectInheritedContentDescriptors(
	stabilitySchemaJson: unknown,
	outputSchemaJson: unknown,
	inputSchemaJson: unknown,
): Map<string, ContentDescriptor> {
	const resolved = new Map<string, ContentDescriptor>();

	if (
		stabilitySchemaJson &&
		typeof stabilitySchemaJson === "object" &&
		!Array.isArray(stabilitySchemaJson)
	) {
		const props = (stabilitySchemaJson as { properties?: unknown }).properties;
		if (props && typeof props === "object" && !Array.isArray(props)) {
			for (const propName of Object.keys(props)) {
				const propNode = resolveSchemaNodeAtPath(stabilitySchemaJson, [
					propName,
				]);
				const desc = extractContentDescriptor(propNode);
				if (desc) {
					resolved.set(propName, desc);
				}
			}
		}
		for (const [propName, desc] of collectLeafContentDescriptors(
			stabilitySchemaJson,
		)) {
			if (!resolved.has(propName) && desc !== "conflict") {
				resolved.set(propName, desc);
			}
		}
	}

	for (const [propName, desc] of collectLeafContentDescriptors(
		outputSchemaJson,
	)) {
		if (!resolved.has(propName) && desc !== "conflict") {
			resolved.set(propName, desc);
		}
	}

	for (const [propName, desc] of collectLeafContentDescriptors(
		inputSchemaJson,
	)) {
		if (!resolved.has(propName) && desc !== "conflict") {
			resolved.set(propName, desc);
		}
	}

	return resolved;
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
		const pickMeta = <T>(
			entry: unknown,
			field: string,
			inlineVal: T | undefined,
			sidecarVal: T | undefined,
		): T | undefined => {
			if (inlineVal !== undefined && !isAutoDerivedField(entry, field)) {
				return inlineVal;
			}
			return sidecarVal !== undefined ? sidecarVal : inlineVal;
		};
		const checks: ContractCheck[] = (components?.checks ?? []).map(
			(entry, index) => {
				const named =
					entry && (typeof entry === "object" || typeof entry === "function")
						? (entry as {
								name?: string;
								desc?: string;
								rule?: string;
								threshold?: string;
							})
						: undefined;
				const name = componentName(entry, `custom-check-${index + 1}`);
				// Hash-safe sidecar declaration fills metadata omitted inline or
				// overrides auto-derived defaults; explicit inline values win.
				const sidecar = metaChecks.find((c) => c.name === name);
				const desc = pickMeta(entry, "desc", named?.desc, sidecar?.desc);
				const rule = pickMeta(entry, "rule", named?.rule, sidecar?.rule);
				const threshold = pickMeta(
					entry,
					"threshold",
					named?.threshold,
					sidecar?.threshold,
				);
				return {
					name,
					...(desc !== undefined ? { desc } : {}),
					...(rule !== undefined ? { rule } : {}),
					...(threshold !== undefined ? { threshold } : {}),
				};
			},
		);
		for (const sidecar of metaChecks) {
			if (!checks.some((c) => c.name === sidecar.name)) {
				checks.push({
					name: sidecar.name,
					...(sidecar.desc !== undefined ? { desc: sidecar.desc } : {}),
					...(sidecar.rule !== undefined ? { rule: sidecar.rule } : {}),
					...(sidecar.threshold !== undefined
						? { threshold: sidecar.threshold }
						: {}),
				});
			}
		}
		const metrics: ContractMetric[] = (components?.metrics ?? []).map(
			(entry, index) => {
				const named =
					entry && (typeof entry === "object" || typeof entry === "function")
						? (entry as Partial<ContractMetric>)
						: undefined;
				const name = componentName(entry, `custom-metric-${index + 1}`);
				const sidecar = metaMetrics.find((m) => m.name === name);
				const desc = pickMeta(entry, "desc", named?.desc, sidecar?.desc);
				const formula = pickMeta(
					entry,
					"formula",
					named?.formula,
					sidecar?.formula,
				);
				const kind = pickMeta(entry, "kind", named?.kind, sidecar?.kind);
				const unit = pickMeta(entry, "unit", named?.unit, sidecar?.unit);
				const polarity = pickMeta(
					entry,
					"polarity",
					named?.polarity,
					sidecar?.polarity,
				);
				const target = pickMeta(
					entry,
					"target",
					named?.target,
					sidecar?.target,
				);
				const primary = pickMeta(
					entry,
					"primary",
					named?.primary,
					sidecar?.primary,
				);
				const headlineKey = pickMeta(
					entry,
					"headlineKey",
					named?.headlineKey,
					sidecar?.headlineKey,
				);
				return {
					name,
					...(desc !== undefined ? { desc } : {}),
					...(formula !== undefined ? { formula } : {}),
					...(kind !== undefined ? { kind } : {}),
					...(unit !== undefined ? { unit } : {}),
					...(polarity !== undefined ? { polarity } : {}),
					...(target !== undefined ? { target } : {}),
					...(primary === true ? { primary: true } : {}),
					...(headlineKey !== undefined ? { headlineKey } : {}),
				};
			},
		);
		for (const sidecar of metaMetrics) {
			if (!metrics.some((m) => m.name === sidecar.name)) {
				metrics.push({
					name: sidecar.name,
					...(sidecar.desc !== undefined ? { desc: sidecar.desc } : {}),
					...(sidecar.formula !== undefined
						? { formula: sidecar.formula }
						: {}),
					...(sidecar.kind !== undefined ? { kind: sidecar.kind } : {}),
					...(sidecar.unit !== undefined ? { unit: sidecar.unit } : {}),
					...(sidecar.polarity !== undefined
						? { polarity: sidecar.polarity }
						: {}),
					...(sidecar.target !== undefined ? { target: sidecar.target } : {}),
					...(sidecar.primary === true ? { primary: true } : {}),
					...(sidecar.headlineKey !== undefined
						? { headlineKey: sidecar.headlineKey }
						: {}),
				});
			}
		}
		const inputSchema = safeJsonSchema(probe.workflow?.input);
		const outputSchema = safeJsonSchema(probe.workflow?.result);
		const stabilitySchemaJson = safeJsonSchema(
			(spec as { schema?: unknown } | undefined)?.schema,
		);
		const contentByField = collectInheritedContentDescriptors(
			stabilitySchemaJson,
			outputSchema,
			inputSchema,
		);
		const itemContent =
			contentByField.size > 0
				? Object.fromEntries(contentByField.entries())
				: undefined;
		const goldenAdapter =
			probe.golden?.stabilityItemAdapter ?? probe.golden?.adapt;
		const goldenTargets = probe.golden?.targets;
		const identitySource = identitySourceOf(spec);
		return {
			stability: spec
				? {
						fields: Object.entries(rules ?? {}).map(([field, comparison]) => {
							const rule = contractFieldRule(field, comparison);
							const content = contentByField.get(field);
							return content ? { ...rule, content } : rule;
						}),
						itemsSource: spec.items.toString(),
						identity: resolvedIdentityOf(spec),
						...(identitySource !== undefined ? { identitySource } : {}),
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
						...(goldenAdapter
							? {
									adapterSource: goldenAdapter.toString(),
								}
							: {}),
						...(goldenTargets ? { targets: goldenTargets } : {}),
					}
				: null,
			...(goldenTargets ? { goldenTargets } : {}),
			checks,
			metrics,
			resolvedIdentity: resolvedIdentityOf(spec),
			...(identitySource !== undefined ? { identitySource } : {}),
			...(itemContent ? { itemContent } : {}),
			...(inputSchema !== undefined ? { inputSchema } : {}),
			...(outputSchema !== undefined ? { outputSchema } : {}),
		};
	} catch {
		return undefined;
	}
}
