/**
 * Stability computation — shared by the stabilize CLI and the matrix page
 * (docs/stability-run.md). Three layers: infra / structural / semantic.
 *
 * Comparison is PLUGGABLE (owner 2026-11-20: «каждая ниша — свои задачи и
 * понятия сверки; фразы могут быть перефразированы при одном смысле —
 * embedding»): the probe declares how to extract comparable items from its
 * result and which similarity kernel to use. Kernels provided by the
 * library: exact, normalized text (NFKC), embedding-cosine (project supplies
 * the embedder via aqven.config), evidence-set Jaccard. A project may also
 * pass its own kernel function — U-statistics works over any symmetric
 * kernel k(a,b) ∈ [0,1] (arXiv 2605.10516).
 */
import {
	type AnyFieldExtractor,
	type AnyFieldMatcher,
	type DetailedMatchResult,
	type FactoryDescriptor,
	type FactoryDescriptorEntry,
	type FieldMatchContext,
	type FieldMatcher,
	type MatchFeatureResult,
	type MatchResult,
	type MaybePromise,
	type NullishPolicy,
	bindMatcher,
	deferredEmbeddingMatcherBrand,
	embeddingMatcher,
	exactMatcher,
	factoryDescriptorBrand,
	factoryProvenance,
	fieldExtractorBrand,
	fieldMatcherBrand,
	hasDeferredMatcher,
	identifierStemExtractor,
	identifiersExtractor,
	normalizeText,
	normalizedMatcher,
	numbersExtractor,
	setMatcher,
	stemExtractor,
	tokensExtractor,
} from "@aqven/matching";
import { type EmbedderInput, resolveEmbedder } from "./embedding-cache";
import { computePartitionReport } from "./partition";
import type { PartitionReport, StabilityPartitionSpec } from "./partition";

/**
 * Тип сравнения поля (owner 2026-11-20: «поля по типам, match/kernel
 * выводятся сами, метрики генерятся»). Или КАСТОМНАЯ функция скорера
 * (a, b) → [0..1] — «закинуть можно что угодно»: она получает оба айтема
 * целиком (любые поля/логика), для match порог ≥ 0.5, в kernel идёт само
 * значение.
 */
export type FieldComparisonKind = "exact" | "normalized" | "embedding" | "set";

export type FieldComparisonFn = (a: StabilityItem, b: StabilityItem) => number;

/**
 * Встроенные extractor'ы признаков (owner 2026-11-24: feature-based
 * matching — generic, «чтобы настраивать по-разному для любых задач»).
 * Канон: Fellegi–Sunter per-attribute comparators — поле раскладывается на
 * признаки, каждый со своим правилом; числовые дискриминаторы — ВЕТО-уровень
 * (AND-гейт), не аддитивный признак (numeric blindness эмбеддеров
 * системный: «Корпус № 1»~«№ 2» = 0.970 при пороге 0.85).
 * - "numbers"/"stem": числовые и буквенно-числовые токены / значение без них;
 * - "identifiers": generic Unicode siblings-маркеры — numbers, одиночные буквы
 *   любого алфавита и римские номера, канонизированные к числам («IV» → 4);
 * - "identifierStem": значение без generic identifiers;
 * - "tokens": множество слов normalizeText-формы.
 * Языковые ординалы и доменные словари сюда НЕ добавляются: probe объявляет их
 * через custom extractor-функцию и композицию с generic identifiers.
 */
export type FeatureExtractorName =
	| "numbers"
	| "stem"
	| "tokens"
	| "identifiers"
	| "identifierStem";

export type FeatureExtractor =
	| FeatureExtractorName
	| ((value: unknown) => unknown);

/** A branded value rule. The field record key selects the raw value; omitted
 * extraction is identity. `threshold` is emitted only by compare-time override
 * resolution — authors normally capture it in the matcher factory. */
export interface FactoryFieldRule<Item = unknown> {
	/** Type-only discriminators keep legacy object-union narrowing intact. */
	readonly type?: undefined;
	readonly rule?: undefined;
	readonly extract?: undefined;
	readonly features?: undefined;
	readonly select?: (item: Readonly<Item>) => unknown;
	readonly extractor?: AnyFieldExtractor;
	readonly matcher: AnyFieldMatcher;
	readonly threshold?: number;
}

export interface LegacyFieldFeatureRule {
	extract: FeatureExtractor;
	rule: FieldComparisonKind | FieldComparisonFn;
	threshold?: number;
}

/** Один признак составного поля: extractor + своё правило со своим порогом. */
export type FieldFeatureRule =
	| LegacyFieldFeatureRule
	| FactoryFieldRule
	| BrandedStabilityMatcher;

/**
 * Составной режим сравнения поля: поле = набор признаков, match — AND-гейт
 * (все признаки обязаны пройти свои пороги — вето), score поля = min
 * признаковых. Объявляется объектной формой, согласованной с
 * FieldComparisonRule:
 *   { type: "features", features: {
 *       stem:    { extract: "stem",    rule: "embedding" },
 *       numbers: { extract: "numbers", rule: "exact" } } }
 */
export interface FieldFeaturesRule {
	type: "features";
	features: Record<string, FieldFeatureRule>;
}

/** Resolved type of any field declaration (composite adds "features"). */
export type ResolvedFieldType =
	| FieldComparisonKind
	| FieldComparisonFn
	| "features";

/** Резолв extractor'а: built-in имя или custom fn → {name, apply}. */
export function resolveFeatureExtractor(extract: FeatureExtractor): {
	name: string;
	apply: (value: unknown) => unknown;
} {
	if (typeof extract === "function") {
		const provenance = factoryProvenance(extract);
		const provenanceName =
			provenance?.factory === "custom" &&
			typeof provenance.options.name === "string"
				? provenance.options.name
				: provenance?.factory;
		return {
			name: provenanceName ?? (extract.name || "custom"),
			apply: extract,
		};
	}
	switch (extract) {
		case "numbers":
			return { name: "numbers", apply: numbersExtractor() };
		case "stem":
			return { name: "stem", apply: stemExtractor() };
		case "tokens":
			return { name: "tokens", apply: tokensExtractor() };
		case "identifiers":
			return { name: "identifiers", apply: identifiersExtractor() };
		case "identifierStem":
			return { name: "identifierStem", apply: identifierStemExtractor() };
	}
	throw new Error(`unknown feature extractor ${JSON.stringify(extract)}`);
}

/**
 * Декларативное правило сверки поля (owner 2026-11-21: «скореры
 * настраиваются — коэффициенты, модели, per-case»): короткая форма —
 * имя механизма ("embedding"), полная — объект с явным порогом.
 * Пороги по умолчанию: embedding 0.85, set (Jaccard) 0.5, fn 0.5.
 */
export interface FieldComparisonRule {
	type: FieldComparisonKind | FieldComparisonFn;
	/** Gate threshold for this field (overrides the mechanism default). */
	threshold?: number;
}

/** A branded matcher with type-only discriminators so legacy union narrowing
 * (`comparison.type === "features"`) remains valid in downstream callers. */
export type BrandedStabilityMatcher = AnyFieldMatcher & {
	readonly type?: undefined;
	readonly rule?: undefined;
	readonly extract?: undefined;
	readonly features?: undefined;
};

/** A field declaration shared by identity, compare and partition consumers. */
export type FieldComparison<Item = unknown> =
	| FieldComparisonKind
	| FieldComparisonFn
	| FieldComparisonRule
	| FieldFeaturesRule
	| FactoryFieldRule<Item>
	| BrandedStabilityMatcher;

/** Factory-first field rule alias accepted in `StabilitySpec.fields`. */
export type MatchRule<Item = unknown> = FieldComparison<Item>;

/** R84 (@418/@422): reuse the probe's existing partition declaration as the
 *  golden compare universe. No partition/custom extraction = no filtering.
 *  The kind discriminator itself always spans every kind; name/group/other
 *  measured fields include only `partition.of`. Missing/unknown kind stays
 *  visible instead of being silently discarded. */
export function fieldInCompareUniverse(
	spec: Pick<StabilitySpec, "partition"> | undefined,
	field: string,
	fields: Record<string, unknown>,
): boolean {
	if (!spec?.partition || "extract" in spec.partition || field === "kind") {
		return true;
	}
	const kind = fields.kind;
	if (kind == null || kind === "" || kind === "unknown") return true;
	return kind === spec.partition.of;
}

/** Optional compare-time threshold override. `"reference"` is accepted only as
 * a deprecated alias for persisted pre-refactor specs. */
export type FieldComparisonOverride =
	| "reference"
	| {
			threshold?: number;
	  }
	| {
			type: "reference";
			threshold?: number;
	  };

export interface StabilityItem {
	/** Stable identity derived by the platform, used for presence masks/pass^k. */
	id: string;
	/** Display text derived from the identity field. NOT the embedding input —
	 * embedding fields vectorize their own fields[field] values. */
	text?: string;
	/** Поля сравнения для декларативной спеки compare (name, zone, groupId…).
	 * set-поля — массивы строк (mergedIds/evidence). */
	fields: Record<string, unknown>;
	/**
	 * Origin tag (best practice 2026-11-20: match ОДНА, направление — тегом):
	 * "golden" у golden-айтемов, иначе "run" (или что проба выставит). Пробе,
	 * которой нужна golden-строгость сверх run-vs-run, НЕ нужна вторая
	 * функция: match(a, b) ветвится по a.source/b.source.
	 */
	source?: string;
}

/** Display text of an item: explicit text → first string compare field → id. */
export function itemText(item: StabilityItem): string {
	if (item.text !== undefined) return item.text;
	if (item.fields) {
		for (const value of Object.values(item.fields)) {
			if (typeof value === "string" && value.length > 0) return value;
		}
	}
	return item.id;
}

export interface StabilitySpec<
	TResult = unknown,
	TItem extends Record<string, unknown> = Record<string, unknown>,
> {
	/** Extract bare field objects; the platform derives id/text. */
	items: (result: TResult) => Array<TItem>;
	/** Single declaration map for every stability field. Fields may be used by
	 * identity, compare, partition, or be technical fields consumed later. */
	fields?: Record<string, MatchRule<TItem>>;
	/** Identity field reference or custom method. Default: first exact/normalized
	 * compare field, otherwise the first string field. The result is normalized
	 * with normalizeText; a field selector also supplies the raw display text. */
	identity?:
		| (keyof TItem & string)
		| (string & {})
		| ((fields: TItem) => string);
	/** Optional threshold overrides by field. Every declared field participates in
	 * matching by default; omitting a field from `fields` excludes it. */
	compare?: Record<string, FieldComparisonOverride>;
	/** Label-free partition comparison over items of one kind. `clusterBy`
	 * references fields; equal values within one run share a local anonymous
	 * cluster, absent union-identity entities are singletons. A custom extract
	 * is the rare escape hatch for result shapes not expressible from items. */
	partition?: StabilityPartitionSpec;
	/** Per-probe embedder override: when set, embedding fields use this
	 * embedder instead of aqven.config resources.embedder. */
	embedder?: EmbedderInput;
	match?: (a: StabilityItem, b: StabilityItem) => boolean;
	/** @deprecated pairwise kernel выводится из compare (среднее сходств
	 * полей); embedding-поля автоматически используют проектный embedder —
	 * отдельный kernel указывать не надо. Оставлено для обратной
	 * совместимости. */
	kernel?: SimilarityKernel | "exact" | "normalized" | "embedding";
}

/** The single probe/golden payload → internal StabilityItem boundary. */
export function toStabilityItem(
	fields: Record<string, unknown>,
	spec: Pick<StabilitySpec, "identity" | "compare" | "fields"> = {},
	source?: string,
): StabilityItem {
	let identityField: string | undefined;
	let identityValue: unknown;
	if (typeof spec.identity === "function") {
		identityValue = spec.identity(fields);
	} else {
		// Default identity (owner 2026-11-24): join ВСЕХ полей — ключ по
		// умолчанию. Identity — bookkeeping/display-ключ (presence-строки,
		// drawer ids, journal refs); матчинг и partition идут через matcher,
		// не через identity. Пробы с длинными полями могут задать более
		// короткий ключ явно (identity: "name" и т.п.).
		if (typeof spec.identity === "string") {
			identityField = spec.identity;
			identityValue = fields[spec.identity];
		} else {
			identityValue = Object.values(fields)
				.map((value) =>
					typeof value === "string" ? value : String(value ?? ""),
				)
				.join(" ");
		}
	}
	const text =
		identityField === undefined
			? undefined
			: typeof identityValue === "string"
				? identityValue
				: String(identityValue ?? "");
	return {
		id: normalizeText(String(identityValue ?? "")),
		...(text === undefined ? {} : { text }),
		fields,
		...(source === undefined ? {} : { source }),
	};
}

export type SimilarityKernel = (a: StabilityItem, b: StabilityItem) => number;

/** Per-feature diagnostic of a composite ("features") field score. */
export interface FieldFeatureScoreEntry {
	feature: string;
	/** Display name of the extractor ("numbers"/"stem"/"tokens"/fn name). */
	extract: string;
	type: FieldComparisonKind | FieldComparisonFn;
	threshold: number;
	score: number;
	notApplicable?: boolean;
	passed?: boolean;
}

export interface FieldScoreEntry {
	field: string;
	/** Display mechanism: the base kind ("embedding"…), "features" for the
	 * composite mode, or the custom fn. */
	type: ResolvedFieldType;
	/** Gate threshold applied to this field (0.85 embedding / 0.5 set /
	 * 0.5 fn by default; overridden by FieldComparisonRule.threshold).
	 * Composite fields report the MIN feature threshold; the per-feature
	 * thresholds live in `features`. Both-missing n/a entries report
	 * threshold 1 with score 1. */
	threshold: number;
	score: number;
	/** The field is undefined/null on BOTH sides (or skipped by NullishPolicy = "skip"):
	 * it does not gate match and is excluded from the kernel denominator. */
	notApplicable?: boolean;
	/** Explicit gate verdict when composite semantics (e.g. `weighted` / `anyOf` /
	 * `arrayMatcher` / explicit threshold) differ from unweighted AND over `features`. */
	passed?: boolean;
	/** Composite mode: per-feature scores (field score = min of these;
	 * match = every feature passes its own threshold — AND-гейт/вето). */
	features?: FieldFeatureScoreEntry[];
}

export interface DerivedComparison {
	match: (a: StabilityItem, b: StabilityItem) => boolean;
	kernel: SimilarityKernel;
	/** Resolved compare rules, including configured thresholds. */
	fields: Array<{
		field: string;
		type: ResolvedFieldType;
		threshold: number;
		features?: ResolvedFieldFeature[];
	}>;
	/** Per-field similarity a↔b — per-field диагностика нестабильности. */
	fieldScores: (a: StabilityItem, b: StabilityItem) => FieldScoreEntry[];
}

const sharedMatcherContext = { prepared: undefined, values: [] };
const featureExact = exactMatcher<unknown>();
const featureNormalized = normalizedMatcher<unknown>();
const featureSet = setMatcher<unknown>();

function setJaccard(a: unknown, b: unknown): number {
	return featureSet.compare(a, b, sharedMatcherContext).score;
}

function featureExactEquals(a: unknown, b: unknown): boolean {
	return featureExact.compare(a, b, sharedMatcherContext).score === 1;
}

function normalizedEquals(a: unknown, b: unknown): boolean {
	return featureNormalized.compare(a, b, sharedMatcherContext).score === 1;
}

function scorePrimitiveKind(
	type: FieldComparisonKind | "features",
	left: unknown,
	right: unknown,
	embeddingKernel?: (xv: unknown, yv: unknown) => number,
): number {
	switch (type) {
		case "exact":
			return featureExactEquals(left, right) ? 1 : 0;
		case "normalized":
		case "features":
			return normalizedEquals(left, right) ? 1 : 0;
		case "embedding":
			return embeddingKernel
				? embeddingKernel(left, right)
				: normalizedEquals(left, right)
					? 1
					: 0;
		case "set":
			return setJaccard(left, right);
	}
}

function evaluateResolvedFeature(
	feature: ResolvedFieldFeature,
	av: unknown,
	bv: unknown,
	a: StabilityItem,
	b: StabilityItem,
	embeddingKernel?: (xv: unknown, yv: unknown) => number,
): DetailedMatchResult {
	const { type } = feature;
	const runtime = runtimeRuleOf(feature);
	if (runtime) {
		return evaluateRuntimeRule(runtime, av, bv, a, b, embeddingKernel);
	}
	if (typeof type === "function") {
		const score = type(a, b);
		return {
			score,
			threshold: feature.threshold,
			passed: score >= feature.threshold,
		};
	}
	const { apply } = resolveFeatureExtractor(feature.extract);
	const xv = apply(av);
	const yv = apply(bv);
	const score = scorePrimitiveKind(type, xv, yv, embeddingKernel);
	return {
		score,
		threshold: feature.threshold,
		passed: score >= feature.threshold,
	};
}

/** Verdict of the reusable feature-based matcher (see matchFeatures). */
export interface FeatureMatchVerdict {
	/** AND-гейт: every applicable feature passed its own threshold (veto semantics). */
	match: boolean;
	/** Field score = MIN of applicable per-feature scores (weakest feature). */
	score: number;
	notApplicable?: boolean;
	perFeature: FieldFeatureScoreEntry[];
}

/**
 * ЭКСПОРТИРУЕМАЯ feature-based сверка двух сырых значений (owner 2026-11-24:
 * «вынести этот алгоритм в ФУНКЦИЮ и переиспользовать в workflow-коде»).
 * Тот же источник, что и composite-режим stability fields: extractors,
 * AND-гейт, score = min. fn-правила получают minimal wrapper-айтемы со
 * значением в fields.value. Embedding-признаки — через
 * options.embeddingFeatures[feature] kernel над ИЗВЛЕЧЁННЫМИ значениями
 * (например cosine по заранее посчитанным векторам стемов); без kernel —
 * честный fallback normalized equality.
 */
export function matchFeatures(
	a: unknown,
	b: unknown,
	features: Record<string, FieldFeatureRule>,
	options?: {
		embeddingFeatures?: Record<string, (xv: unknown, yv: unknown) => number>;
		embeddingThreshold?: number;
		setThreshold?: number;
	},
): FeatureMatchVerdict {
	// Wrapper-айтемы для fn-правил: значение доступно как fields.value.
	const wrap = (value: unknown): StabilityItem => ({
		id: normalizeText(String(value ?? "")),
		fields: { value },
	});
	const wa = wrap(a);
	const wb = wrap(b);
	const perFeature: FieldFeatureScoreEntry[] = Object.entries(features).map(
		([name, rule]) => {
			const resolved = resolveFieldFeature(name, rule, options);
			const result = evaluateResolvedFeature(
				resolved,
				a,
				b,
				wa,
				wb,
				options?.embeddingFeatures?.[name],
			);
			return {
				feature: name,
				extract: resolveFeatureExtractor(resolved.extract).name,
				type: resolved.type,
				threshold: resolved.threshold,
				score: result.score,
				...(result.notApplicable ? { notApplicable: true } : {}),
			};
		},
	);
	const applicable = perFeature.filter((feature) => !feature.notApplicable);
	if (applicable.length === 0) {
		return {
			match: true,
			score: 1,
			...(perFeature.length > 0 ? { notApplicable: true } : {}),
			perFeature,
		};
	}
	return {
		match: applicable.every((feature) => feature.score >= feature.threshold),
		score: Math.min(...applicable.map((feature) => feature.score)),
		perFeature,
	};
}

/** Выводит match/kernel/fieldScores из декларативной спеки полей.
 * AND по полям для match (embedding-поле: cosine ≥ threshold), kernel —
 * среднее сходств полей. */
/**
 * Единое место настройки (owner 2026-11-20: «поля + тип — дальше само»).
 * Семантика типов с дефолт-порогами, больше ничего настраивать не надо:
 * - exact / normalized: поле-гейт (must equal) — по ER-практике это
 *   blocking-поля: сначала гейт, потом сходство;
 * - set: Jaccard ≥ 0.5 (частичное пересечение — норма между ранами;
 *   требовать 1.0 было нашей ошибкой дизайна);
 * - embedding: cosine >= threshold (from aqven.config resources.embedder,
 *   default 0.85; текст для эмбеддинга — СЫРОЙ, не нормализованный).
 * match = гейт exact-полей + каждое остальное поле выше своего порога;
 * kernel = среднее сходств полей (pairwise-метрика); golden-матчинг — тем же
 * derived matcher'ом (одна декларация на всё).
 */
/** Резолв одной записи compare в {type, threshold} с дефолтами механизма
 * (embedding 0.85 / set 0.5 / fn 0.5 / гейты 1). Единственное место, где
 * живут дефолтные пороги — UI обязан брать их отсюда, а не хардкодить. */
export interface ResolvedFieldFeature {
	feature: string;
	extract: FeatureExtractor;
	type: FieldComparisonKind | FieldComparisonFn;
	threshold: number;
}

export interface ResolvedFieldRule {
	type: ResolvedFieldType;
	/** Composite mode: the MIN feature threshold (display/presence marker —
	 * the gate itself is per-feature, see `features`). */
	threshold: number;
	/** Composite mode: resolved per-feature rules. Undefined otherwise. */
	features?: ResolvedFieldFeature[];
}

type RuntimeExtractor = ((value: unknown) => unknown) & {
	readonly prepare?: (values: readonly unknown[]) => MaybePromise<unknown>;
};

type RuntimeMatcher = {
	readonly prepare?: (values: readonly unknown[]) => MaybePromise<unknown>;
	compare(
		left: unknown,
		right: unknown,
		context: FieldMatchContext<unknown, unknown>,
	): MatchResult;
	compareDetailed?(
		left: unknown,
		right: unknown,
		context: FieldMatchContext<unknown, unknown>,
	): DetailedMatchResult;
	readonly [deferredEmbeddingMatcherBrand]?: true;
};

interface DirectFeatureMeta {
	readonly extract: FeatureExtractor;
	readonly type: FieldComparisonKind | FieldComparisonFn;
}

interface RuntimeRule {
	kind: FieldComparisonKind | "custom" | "combinator";
	extractor: RuntimeExtractor;
	matcher: RuntimeMatcher;
	factory: boolean;
	descriptor?: FactoryDescriptor;
	explicitNullish?: NullishPolicy;
	thresholdOverride?: number;
	isComposite?: boolean;
	needsExplicitPassed?: boolean;
	directFeatureMeta?: ReadonlyMap<string, DirectFeatureMeta>;
	context: FieldMatchContext<unknown, unknown>;
}

const runtimeRuleBrand = Symbol("stability.resolvedRuntimeRule");
const syntheticDisplayMarker = Symbol("stability.syntheticDisplayMarker");
const identityValue = (value: unknown): unknown => value;
const strictTopLevelExact = exactMatcher<unknown>();
const legacyDeferredEmbedding = embeddingMatcher<unknown>();

const BUILTIN_EXTRACTOR_NAMES = new Set<FeatureExtractorName>([
	"numbers",
	"stem",
	"tokens",
	"identifiers",
	"identifierStem",
]);

/** True when a function was synthesized to represent a declarative matcher/target
 * in legacy metadata (contract snapshots skip `.toString()` on these). */
export function isSyntheticRuleDisplay(value: unknown): boolean {
	return (
		typeof value === "function" &&
		(value as { readonly [syntheticDisplayMarker]?: boolean })[
			syntheticDisplayMarker
		] === true
	);
}

function makeSyntheticExtractorDisplay(label: string): FeatureExtractor {
	const fn = (value: unknown) => value;
	Object.defineProperty(fn, "name", { value: label, configurable: true });
	Object.defineProperty(fn, syntheticDisplayMarker, { value: true });
	return fn;
}

function makeSyntheticTypeDisplay(label: string): FieldComparisonFn {
	const fn: FieldComparisonFn = () => 0;
	Object.defineProperty(fn, "name", { value: label, configurable: true });
	Object.defineProperty(fn, syntheticDisplayMarker, { value: true });
	return fn;
}

function withRuntimeRule<Rule extends object>(
	rule: Rule,
	runtime: RuntimeRule,
): Rule {
	Object.defineProperty(rule, runtimeRuleBrand, {
		value: runtime,
		enumerable: false,
	});
	return rule;
}

function runtimeRuleOf(rule: object): RuntimeRule | undefined {
	return (rule as { readonly [runtimeRuleBrand]?: RuntimeRule })[
		runtimeRuleBrand
	];
}

function asRuntimeMatcher(matcher: AnyFieldMatcher): RuntimeMatcher {
	return matcher as unknown as RuntimeMatcher;
}

function makeRuntimeRule(
	kind: RuntimeRule["kind"],
	matcher: AnyFieldMatcher,
	extractor: RuntimeExtractor,
	factory: boolean,
	extra?: Omit<
		RuntimeRule,
		"kind" | "matcher" | "extractor" | "factory" | "context"
	>,
): RuntimeRule {
	return {
		kind,
		extractor,
		matcher: asRuntimeMatcher(matcher),
		factory,
		...(extra ?? {}),
		context: { prepared: undefined, values: [] },
	};
}

function legacyRuntimeRule(
	kind: FieldComparisonKind,
	feature: boolean,
	extract?: FeatureExtractor,
): RuntimeRule {
	const extractor: RuntimeExtractor = feature
		? (value) =>
				resolveFeatureExtractor(extract as FeatureExtractor).apply(value)
		: identityValue;
	switch (kind) {
		case "exact":
			return makeRuntimeRule(
				kind,
				feature ? featureExact : strictTopLevelExact,
				extractor,
				false,
			);
		case "normalized":
			return makeRuntimeRule(kind, featureNormalized, extractor, false);
		case "set":
			return makeRuntimeRule(kind, featureSet, extractor, false);
		case "embedding":
			return makeRuntimeRule(kind, legacyDeferredEmbedding, extractor, false);
	}
}

function isBrandedFieldMatcher(value: unknown): value is AnyFieldMatcher {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		(value as { readonly [fieldMatcherBrand]?: unknown })[fieldMatcherBrand] ===
			true &&
		typeof (value as { compare?: unknown }).compare === "function"
	);
}

function hasFactoryRuleKeys(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!isBrandedFieldMatcher(value) &&
		("matcher" in value || "extractor" in value || "select" in value)
	);
}

function isFactoryDeclaration(
	value: unknown,
): value is Record<string, unknown> | AnyFieldMatcher {
	return isBrandedFieldMatcher(value) || hasFactoryRuleKeys(value);
}

function toFactoryDeclarationRecord(
	value: Record<string, unknown> | AnyFieldMatcher,
): Record<string, unknown> {
	return isBrandedFieldMatcher(value) ? { matcher: value } : value;
}

function factoryExtractorDisplay(
	extractor: RuntimeExtractor,
): FeatureExtractor {
	const factory = factoryProvenance(extractor)?.factory;
	switch (factory) {
		case "numbers":
		case "stem":
		case "tokens":
		case "identifiers":
		case "identifierStem":
			return factory;
		default:
			return extractor;
	}
}

function descriptorHasFactory(
	descriptor: FactoryDescriptor | undefined,
	factory: string,
): boolean {
	if (!descriptor) return false;
	if (descriptor.factory === factory) return true;
	if (Array.isArray(descriptor.children)) {
		if (
			descriptor.children.some((child) => descriptorHasFactory(child, factory))
		) {
			return true;
		}
	} else if (descriptor.children && typeof descriptor.children === "object") {
		if (
			Object.values(descriptor.children).some((child) =>
				descriptorHasFactory(child, factory),
			)
		) {
			return true;
		}
	}
	if (Array.isArray(descriptor.entries)) {
		if (
			descriptor.entries.some((entry) =>
				descriptorHasFactory(entry.descriptor, factory),
			)
		) {
			return true;
		}
	}
	return false;
}

function unwrapDescriptor(descriptor: FactoryDescriptor): FactoryDescriptor {
	let current = descriptor;
	while (current.factory === "by" || current.factory === "withNullish") {
		const child = Array.isArray(current.children)
			? current.children[0]
			: undefined;
		if (!child) break;
		current = child;
	}
	return current;
}

function explicitNullishOf(
	descriptor: FactoryDescriptor | undefined,
): NullishPolicy | undefined {
	let current = descriptor;
	while (current) {
		const nullish = current.options?.nullish;
		if (
			nullish === "mismatch" ||
			nullish === "skip" ||
			nullish === "bothNullMatch"
		) {
			return nullish;
		}
		if (current.factory === "by" || current.factory === "withNullish") {
			current = Array.isArray(current.children)
				? current.children[0]
				: undefined;
			continue;
		}
		break;
	}
	return undefined;
}

function extractorForLabel(label: string): FeatureExtractor {
	return BUILTIN_EXTRACTOR_NAMES.has(label as FeatureExtractorName)
		? (label as FeatureExtractorName)
		: makeSyntheticExtractorDisplay(label);
}

interface DescriptorResolution {
	readonly type: ResolvedFieldType;
	readonly kind: RuntimeRule["kind"];
	readonly threshold: number;
	readonly features?: ResolvedFieldFeature[];
	readonly directFeatureMeta?: ReadonlyMap<string, DirectFeatureMeta>;
	readonly extractLabel?: string;
	readonly isComposite: boolean;
	readonly needsExplicitPassed: boolean;
}

function resolveCompositeEntryItems(
	descriptor: FactoryDescriptor,
): Array<{ key: string; descriptor?: FactoryDescriptor }> {
	if (Array.isArray(descriptor.entries) && descriptor.entries.length > 0) {
		return descriptor.entries.map((entry, idx) => ({
			key: entry.key ?? String(idx),
			descriptor: entry.descriptor,
		}));
	}
	if (Array.isArray(descriptor.children)) {
		return descriptor.children.map((child, idx) => ({
			key: String(idx),
			descriptor: child,
		}));
	}
	if (descriptor.children && typeof descriptor.children === "object") {
		return Object.entries(descriptor.children).map(([key, child]) => ({
			key,
			descriptor: child,
		}));
	}
	return [];
}

function resolveDescriptorSummary(
	descriptor: FactoryDescriptor,
	options?: { embeddingThreshold?: number; setThreshold?: number },
): DescriptorResolution {
	switch (descriptor.factory) {
		case "exact":
		case "normalized":
		case "embedding":
		case "set": {
			if (
				typeof descriptor.options.threshold !== "number" ||
				!Number.isFinite(descriptor.options.threshold) ||
				typeof descriptor.thresholdExplicit !== "boolean"
			) {
				throw new Error(
					"factory field matcher descriptor has an invalid threshold",
				);
			}
			const threshold = descriptor.thresholdExplicit
				? descriptor.options.threshold
				: mechanismDefaultThreshold(descriptor.factory, options);
			return {
				type: descriptor.factory,
				kind: descriptor.factory,
				threshold,
				isComposite: false,
				needsExplicitPassed: false,
			};
		}
		case "custom": {
			const name =
				typeof descriptor.options.name === "string" &&
				descriptor.options.name.length > 0
					? descriptor.options.name
					: "custom";
			const threshold =
				typeof descriptor.options.threshold === "number" &&
				Number.isFinite(descriptor.options.threshold)
					? descriptor.options.threshold
					: 0.5;
			return {
				type: makeSyntheticTypeDisplay(name),
				kind: "custom",
				threshold,
				isComposite: false,
				needsExplicitPassed: true,
			};
		}
		case "by": {
			const target =
				typeof descriptor.options.target === "string" &&
				descriptor.options.target.length > 0
					? descriptor.options.target
					: "accessor";
			const child = Array.isArray(descriptor.children)
				? descriptor.children[0]
				: undefined;
			if (!child) {
				return {
					type: makeSyntheticTypeDisplay(`by(${target})`),
					kind: "combinator",
					threshold: 0.5,
					extractLabel: target,
					isComposite: false,
					needsExplicitPassed: true,
				};
			}
			const inner = resolveDescriptorSummary(child, options);
			return {
				...inner,
				extractLabel: target,
			};
		}
		case "withNullish": {
			const child = Array.isArray(descriptor.children)
				? descriptor.children[0]
				: undefined;
			if (!child) {
				return {
					type: "exact",
					kind: "combinator",
					threshold: 1,
					isComposite: false,
					needsExplicitPassed: false,
				};
			}
			return resolveDescriptorSummary(child, options);
		}
		case "features":
		case "object":
		case "anyOf":
		case "array": {
			const rawEntries =
				descriptor.factory === "array"
					? [
							{
								key: "element",
								descriptor: Array.isArray(descriptor.children)
									? descriptor.children[0]
									: undefined,
							},
						]
					: resolveCompositeEntryItems(descriptor);
			const flattened: ResolvedFieldFeature[] = [];
			const directFeatureMeta = new Map<string, DirectFeatureMeta>();
			for (const entry of rawEntries) {
				const child = entry.descriptor;
				if (!child) {
					const fallbackType = makeSyntheticTypeDisplay("custom");
					directFeatureMeta.set(entry.key, {
						extract: extractorForLabel(entry.key),
						type: fallbackType,
					});
					flattened.push({
						feature: entry.key,
						extract: extractorForLabel(entry.key),
						type: fallbackType,
						threshold: 0.5,
					});
					continue;
				}
				const childSummary = resolveDescriptorSummary(child, options);
				const extractLabel =
					childSummary.extractLabel && childSummary.extractLabel !== "accessor"
						? childSummary.extractLabel
						: entry.key;
				const extract = extractorForLabel(extractLabel);
				if (childSummary.type === "features" && childSummary.features) {
					const nestedType = makeSyntheticTypeDisplay(child.factory);
					directFeatureMeta.set(entry.key, { extract, type: nestedType });
					for (const nested of childSummary.features) {
						flattened.push({
							feature: `${entry.key}.${nested.feature}`,
							extract: nested.extract,
							type: nested.type,
							threshold: nested.threshold,
						});
					}
				} else {
					const featureType =
						typeof childSummary.type === "function" ||
						childSummary.type === "exact" ||
						childSummary.type === "normalized" ||
						childSummary.type === "embedding" ||
						childSummary.type === "set"
							? childSummary.type
							: makeSyntheticTypeDisplay(child.factory);
					directFeatureMeta.set(entry.key, { extract, type: featureType });
					flattened.push({
						feature: entry.key,
						extract,
						type: featureType,
						threshold: childSummary.threshold,
					});
				}
			}
			const explicitThreshold =
				descriptor.thresholdExplicit === true &&
				typeof descriptor.options.threshold === "number" &&
				Number.isFinite(descriptor.options.threshold)
					? descriptor.options.threshold
					: undefined;
			const threshold =
				explicitThreshold ??
				(descriptor.factory === "array"
					? typeof descriptor.options.threshold === "number" &&
						Number.isFinite(descriptor.options.threshold)
						? descriptor.options.threshold
						: 0.5
					: descriptor.options.weighted === true
						? 0.5
						: flattened.length === 0
							? 1
							: Math.min(...flattened.map((feature) => feature.threshold)));
			const isWeighted = descriptor.options.weighted === true;
			return {
				type: "features",
				kind: "combinator",
				threshold,
				features: flattened,
				directFeatureMeta,
				isComposite: true,
				needsExplicitPassed:
					descriptor.factory === "anyOf" ||
					descriptor.factory === "array" ||
					isWeighted ||
					explicitThreshold !== undefined,
			};
		}
		default:
			throw new Error(
				`unknown field matcher factory ${JSON.stringify(descriptor.factory)}`,
			);
	}
}

function resolveFactoryParts(
	declaration: Record<string, unknown>,
	options?: { embeddingThreshold?: number; setThreshold?: number },
): {
	type: ResolvedFieldType;
	kind: RuntimeRule["kind"];
	threshold: number;
	extract: FeatureExtractor;
	features?: ResolvedFieldFeature[];
	runtime: RuntimeRule;
} {
	if (
		"type" in declaration ||
		"rule" in declaration ||
		"extract" in declaration ||
		"features" in declaration
	) {
		throw new Error("factory field rules must not mix legacy and branded keys");
	}
	if (
		Object.keys(declaration).some(
			(key) =>
				key !== "select" &&
				key !== "extractor" &&
				key !== "matcher" &&
				key !== "threshold",
		)
	) {
		throw new Error("factory field rule contains unknown declaration keys");
	}
	const matcher = declaration.matcher as AnyFieldMatcher | undefined;
	if (
		!matcher ||
		typeof matcher !== "object" ||
		matcher[fieldMatcherBrand] !== true ||
		typeof matcher.compare !== "function"
	) {
		throw new Error("factory field matcher must be a branded FieldMatcher");
	}
	if (matcher.prepare !== undefined && typeof matcher.prepare !== "function") {
		throw new Error("factory field matcher prepare must be a function");
	}
	const descriptor = (
		matcher as AnyFieldMatcher & {
			readonly [factoryDescriptorBrand]?: FactoryDescriptor;
		}
	)[factoryDescriptorBrand];
	if (!descriptor) {
		throw new Error("unknown field matcher factory undefined");
	}
	const summary = resolveDescriptorSummary(descriptor, options);
	const select = declaration.select as
		| ((value: unknown) => unknown)
		| undefined;
	if (select !== undefined && typeof select !== "function") {
		throw new Error("factory field select must be a function");
	}
	const extractor = declaration.extractor as AnyFieldExtractor | undefined;
	if (extractor !== undefined && typeof extractor !== "function") {
		throw new Error("factory field extractor must be a function");
	}
	if (
		extractor?.prepare !== undefined &&
		typeof extractor.prepare !== "function"
	) {
		throw new Error("factory field extractor prepare must be a function");
	}
	const baseExtractor = (extractor ?? identityValue) as RuntimeExtractor;
	const runtimeExtractor: RuntimeExtractor = select
		? Object.assign(
				(value: unknown) => baseExtractor(select(value)),
				baseExtractor.prepare ? { prepare: baseExtractor.prepare } : {},
			)
		: baseExtractor;
	const declaredThreshold = declaration.threshold;
	if (
		declaredThreshold !== undefined &&
		(typeof declaredThreshold !== "number" ||
			!Number.isFinite(declaredThreshold))
	) {
		throw new Error("factory field threshold must be finite");
	}
	const threshold = declaredThreshold ?? summary.threshold;
	return {
		type: summary.type,
		kind: summary.kind,
		threshold,
		extract: summary.extractLabel
			? extractorForLabel(summary.extractLabel)
			: factoryExtractorDisplay(runtimeExtractor),
		...(summary.features !== undefined ? { features: summary.features } : {}),
		runtime: makeRuntimeRule(summary.kind, matcher, runtimeExtractor, true, {
			descriptor,
			explicitNullish: explicitNullishOf(descriptor),
			...(declaredThreshold !== undefined
				? { thresholdOverride: declaredThreshold }
				: {}),
			isComposite: summary.isComposite,
			needsExplicitPassed: summary.needsExplicitPassed,
			...(summary.directFeatureMeta
				? { directFeatureMeta: summary.directFeatureMeta }
				: {}),
		}),
	};
}

function resolveLocalNullish(
	left: unknown,
	right: unknown,
	threshold: number,
	policy: NullishPolicy,
): DetailedMatchResult | undefined {
	const leftNull = left === null || left === undefined;
	const rightNull = right === null || right === undefined;
	if (!leftNull && !rightNull) return undefined;
	switch (policy) {
		case "skip":
			return { score: 1, threshold, passed: true, notApplicable: true };
		case "bothNullMatch":
			return leftNull && rightNull
				? { score: 1, threshold, passed: 1 >= threshold }
				: { score: 0, threshold, passed: false };
		case "mismatch":
			return { score: 0, threshold, passed: false };
	}
}

function evaluateRuntimeRule(
	runtime: RuntimeRule,
	av: unknown,
	bv: unknown,
	_a: StabilityItem,
	_b: StabilityItem,
	embeddingKernel?: (xv: unknown, yv: unknown) => number,
	overrideThreshold?: number,
): DetailedMatchResult {
	const xv = runtime.extractor(av);
	const yv = runtime.extractor(bv);
	const threshold = overrideThreshold ?? runtime.thresholdOverride ?? 0.85;
	if (runtime.kind === "embedding" && embeddingKernel) {
		const nullish = resolveLocalNullish(
			xv,
			yv,
			threshold,
			runtime.explicitNullish ?? "mismatch",
		);
		if (nullish) return nullish;
		const score = embeddingKernel(xv, yv);
		return { score, threshold, passed: score >= threshold };
	}
	if (
		hasDeferredMatcher(runtime.matcher) &&
		runtime.context.prepared === undefined
	) {
		if (runtime.kind === "embedding") {
			const nullish = resolveLocalNullish(
				xv,
				yv,
				threshold,
				runtime.explicitNullish ?? "mismatch",
			);
			if (nullish) return nullish;
			const score = normalizedEquals(xv, yv) ? 1 : 0;
			return { score, threshold, passed: score >= threshold };
		}
		throw new Error(
			"composite matcher contains an unbound deferred embeddingMatcher(); prepareCompareMatcher(...) must bind resources before scoring",
		);
	}
	const result = runtime.matcher.compareDetailed
		? runtime.matcher.compareDetailed(xv, yv, runtime.context)
		: runtime.matcher.compare(xv, yv, runtime.context);
	if (!result || !Number.isFinite(result.score)) {
		throw new Error("factory field matcher must return a finite score");
	}
	return result;
}

function mechanismDefaultThreshold(
	type: FieldComparisonKind | FieldComparisonFn,
	options?: { embeddingThreshold?: number; setThreshold?: number },
): number {
	return typeof type === "function"
		? 0.5
		: type === "embedding"
			? (options?.embeddingThreshold ?? 0.85)
			: type === "set"
				? (options?.setThreshold ?? 0.5)
				: 1;
}

function assertFieldType(
	type: unknown,
): asserts type is FieldComparisonKind | FieldComparisonFn {
	if (
		typeof type === "function" ||
		type === "exact" ||
		type === "normalized" ||
		type === "embedding" ||
		type === "set"
	) {
		return;
	}
	throw new Error(`unknown field comparison type ${JSON.stringify(type)}`);
}

function resolveFieldFeature(
	feature: string,
	rule: FieldFeatureRule,
	options?: { embeddingThreshold?: number; setThreshold?: number },
): ResolvedFieldFeature {
	if (isFactoryDeclaration(rule)) {
		const resolved = resolveFactoryParts(
			toFactoryDeclarationRecord(rule),
			options,
		);
		const featureType =
			resolved.type === "features"
				? makeSyntheticTypeDisplay(
						resolved.runtime.descriptor?.factory ?? "features",
					)
				: resolved.type;
		return withRuntimeRule(
			{
				feature,
				extract: resolved.extract,
				type: featureType,
				threshold: resolved.threshold,
			},
			resolved.runtime,
		);
	}
	const legacy = rule as LegacyFieldFeatureRule;
	const type = legacy?.rule;
	assertFieldType(type);
	if (typeof type === "function") {
		return {
			feature,
			extract: legacy.extract,
			type,
			threshold: legacy.threshold ?? mechanismDefaultThreshold(type, options),
		};
	}
	return withRuntimeRule(
		{
			feature,
			extract: legacy.extract,
			type,
			threshold: legacy.threshold ?? mechanismDefaultThreshold(type, options),
		},
		legacyRuntimeRule(type, true, legacy.extract),
	);
}

export function resolveFieldRule(
	comparison: FieldComparison,
	options?: { embeddingThreshold?: number; setThreshold?: number },
): ResolvedFieldRule {
	if (isFactoryDeclaration(comparison)) {
		const resolved = resolveFactoryParts(
			toFactoryDeclarationRecord(comparison),
			options,
		);
		return withRuntimeRule(
			{
				type: resolved.type,
				threshold: resolved.threshold,
				...(resolved.features !== undefined
					? { features: resolved.features }
					: {}),
			},
			resolved.runtime,
		);
	}
	if (
		typeof comparison === "object" &&
		comparison !== null &&
		"type" in comparison &&
		comparison.type === "features"
	) {
		const declared =
			"features" in comparison &&
			typeof comparison.features === "object" &&
			comparison.features !== null
				? comparison.features
				: {};
		const features = Object.entries(declared).map(([feature, rule]) =>
			resolveFieldFeature(feature, rule, options),
		);
		return {
			type: "features",
			threshold:
				features.length === 0
					? 1
					: Math.min(...features.map((feature) => feature.threshold)),
			features,
		};
	}
	const type =
		typeof comparison === "object" && comparison !== null
			? (comparison as FieldComparisonRule).type
			: comparison;
	assertFieldType(type);
	const defaultThreshold = mechanismDefaultThreshold(type, options);
	const threshold =
		typeof comparison === "object" && comparison !== null
			? ((comparison as FieldComparisonRule).threshold ?? defaultThreshold)
			: defaultThreshold;
	if (typeof type === "function") return { type, threshold };
	return withRuntimeRule({ type, threshold }, legacyRuntimeRule(type, false));
}

/** Resolve declared field rules plus optional compare-time threshold overrides. */
export function resolveCompareRules(
	spec: Pick<StabilitySpec, "fields" | "compare">,
): Record<string, FieldComparison> | undefined {
	if (spec.fields === undefined && spec.compare === undefined) return undefined;
	const resolved: Record<string, FieldComparison> = { ...(spec.fields ?? {}) };
	for (const [field, override] of Object.entries(spec.compare ?? {})) {
		const declaration = spec.fields?.[field];
		if (declaration === undefined) {
			throw new Error(
				`compare field "${field}" is not declared in stability.fields`,
			);
		}
		if (override === "reference") continue; // deprecated alias
		if (
			override === null ||
			typeof override !== "object" ||
			Array.isArray(override)
		) {
			throw new Error(
				`compare override for field "${field}" may only override threshold`,
			);
		}
		const keys = Object.keys(override);
		if (
			keys.some((key) => key !== "threshold" && key !== "type") ||
			("type" in override && override.type !== "reference")
		) {
			throw new Error(
				`compare override for field "${field}" may only override threshold`,
			);
		}
		const base = resolveFieldRule(declaration);
		if (base.type === "features") {
			// Составной режим: пороги живут per-feature в декларации; общий
			// override порога не имеет смысла (AND-гейт разных механизмов).
			if (override.threshold !== undefined) {
				throw new Error(
					`compare override for field "${field}": composite "features" rules declare thresholds per feature`,
				);
			}
			resolved[field] = declaration;
			continue;
		}
		if (isFactoryDeclaration(declaration)) {
			const record = toFactoryDeclarationRecord(
				declaration,
			) as unknown as FactoryFieldRule;
			resolved[field] = {
				...record,
				threshold: override.threshold ?? base.threshold,
			};
			continue;
		}
		resolved[field] = {
			type: base.type,
			threshold: override.threshold ?? base.threshold,
		} satisfies FieldComparisonRule;
	}
	return resolved;
}

type DescriptorCarrier = {
	readonly [factoryDescriptorBrand]?: FactoryDescriptor;
};

type FactoryDeclarationProjection = {
	type: "factory";
	matcher: Record<string, unknown>;
	extractor?: Record<string, unknown>;
	threshold?: number;
};

function descriptorOf(value: object): FactoryDescriptor | undefined {
	return (value as DescriptorCarrier)[factoryDescriptorBrand];
}

function projectDescriptorEntry(
	entry: FactoryDescriptorEntry,
	consumer: string,
	seen: Set<object>,
): Record<string, unknown> {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
		throw new Error(`${consumer} descriptor entry is malformed`);
	}
	if (entry.key !== undefined && typeof entry.key !== "string") {
		throw new Error(`${consumer} descriptor entry key must be a string`);
	}
	if (
		entry.weight !== undefined &&
		(typeof entry.weight !== "number" || !Number.isFinite(entry.weight))
	) {
		throw new Error(`${consumer} descriptor entry weight must be finite`);
	}
	if (entry.source !== undefined && typeof entry.source !== "string") {
		throw new Error(`${consumer} descriptor entry source must be a string`);
	}
	return {
		...(entry.key === undefined ? {} : { key: entry.key }),
		...(entry.weight === undefined ? {} : { weight: entry.weight }),
		...(entry.descriptor === undefined
			? {}
			: {
					descriptor: projectDescriptor(
						entry.descriptor,
						`${consumer} entry`,
						seen,
					),
				}),
		...(entry.source === undefined ? {} : { source: entry.source }),
	};
}

/** Descriptors are declaration data, not resource bags. Validate their runtime
 * shape before copying so a malformed descriptor can neither break serialization
 * obscurely nor smuggle an embedder/cache into a fingerprint or snapshot. */
function projectDescriptor(
	descriptor: FactoryDescriptor,
	consumer: string,
	seen: Set<object> = new Set(),
): Record<string, unknown> {
	if (
		typeof descriptor !== "object" ||
		descriptor === null ||
		Array.isArray(descriptor) ||
		typeof descriptor.factory !== "string" ||
		descriptor.factory.length === 0 ||
		typeof descriptor.options !== "object" ||
		descriptor.options === null ||
		Array.isArray(descriptor.options) ||
		(descriptor.thresholdExplicit !== undefined &&
			typeof descriptor.thresholdExplicit !== "boolean")
	) {
		throw new Error(`${consumer} descriptor is malformed`);
	}
	if (seen.has(descriptor)) {
		throw new Error(`${consumer} descriptor must not contain cycles`);
	}
	seen.add(descriptor);
	try {
		// Object.fromEntries creates own properties even when key === "__proto__".
		const options = Object.fromEntries(
			Object.entries(descriptor.options).map(([key, value]) => {
				if (
					typeof value !== "string" &&
					typeof value !== "boolean" &&
					(typeof value !== "number" || !Number.isFinite(value))
				) {
					throw new Error(
						`${consumer} descriptor option "${key}" must be a finite number, string, or boolean`,
					);
				}
				return [key, value] as const;
			}),
		);
		let children: unknown;
		if (descriptor.children !== undefined) {
			if (Array.isArray(descriptor.children)) {
				children = descriptor.children.map((child, index) =>
					projectDescriptor(child, `${consumer} child[${index}]`, seen),
				);
			} else if (
				typeof descriptor.children === "object" &&
				descriptor.children !== null
			) {
				children = Object.fromEntries(
					Object.entries(descriptor.children).map(([key, child]) => [
						key,
						projectDescriptor(child, `${consumer} child "${key}"`, seen),
					]),
				);
			} else {
				throw new Error(`${consumer} descriptor children are malformed`);
			}
		}
		let entries: unknown;
		if (descriptor.entries !== undefined) {
			if (!Array.isArray(descriptor.entries)) {
				throw new Error(`${consumer} descriptor entries must be an array`);
			}
			entries = descriptor.entries.map((entry) =>
				projectDescriptorEntry(entry, consumer, seen),
			);
		}
		return {
			factory: descriptor.factory,
			options,
			...(descriptor.thresholdExplicit === undefined
				? {}
				: { thresholdExplicit: descriptor.thresholdExplicit }),
			...(children === undefined ? {} : { children }),
			...(entries === undefined ? {} : { entries }),
		};
	} finally {
		seen.delete(descriptor);
	}
}

const VALID_NULLISH_POLICIES = new Set(["mismatch", "skip", "bothNullMatch"]);

function validateNullishOption(value: unknown): void {
	if (value !== undefined && !VALID_NULLISH_POLICIES.has(String(value))) {
		throw new Error("factory field matcher descriptor has invalid nullish");
	}
}

const ALLOWED_OPTIONS_BY_FACTORY: Record<string, ReadonlySet<string>> = {
	exact: new Set(["threshold", "nullish"]),
	normalized: new Set(["threshold", "nullish"]),
	embedding: new Set(["threshold", "nullish"]),
	set: new Set(["threshold", "mode", "nullish", "normalize"]),
	custom: new Set(["name", "threshold", "nullish", "source"]),
	by: new Set(["target"]),
	features: new Set(["threshold", "nullish", "weighted"]),
	object: new Set(["threshold", "nullish", "weighted"]),
	array: new Set(["mode", "threshold", "nullish", "emptyMatch"]),
	anyOf: new Set(["threshold"]),
	withNullish: new Set(["nullish"]),
};

const ALLOWED_EXTRACTOR_OPTIONS_BY_FACTORY: Record<
	string,
	ReadonlySet<string>
> = {
	identity: new Set(),
	stem: new Set(),
	identifiers: new Set(),
	identifierStem: new Set(),
	tokens: new Set(),
	numbers: new Set(),
	custom: new Set(["name", "source"]),
};

function validateExtractorDescriptorOptions(
	descriptor: FactoryDescriptor,
): void {
	const allowed = ALLOWED_EXTRACTOR_OPTIONS_BY_FACTORY[descriptor.factory];
	if (!allowed) {
		throw new Error(
			`unknown field extractor factory ${JSON.stringify(descriptor.factory)}`,
		);
	}
	const keys = Object.keys(descriptor.options);
	if (!keys.every((key) => allowed.has(key))) {
		throw new Error(
			"factory field extractor descriptor contains unknown options",
		);
	}
	if (
		descriptor.factory === "custom" &&
		(typeof descriptor.options.name !== "string" ||
			descriptor.options.name.trim().length === 0)
	) {
		throw new Error("factory custom extractor descriptor requires a name");
	}
}

function validateMatcherDescriptorOptions(descriptor: FactoryDescriptor): void {
	const allowed = ALLOWED_OPTIONS_BY_FACTORY[descriptor.factory];
	if (!allowed) {
		throw new Error(
			`unknown field matcher factory ${JSON.stringify(descriptor.factory)}`,
		);
	}
	const keys = Object.keys(descriptor.options);
	if (!keys.every((key) => allowed.has(key))) {
		throw new Error(
			"factory field matcher descriptor contains unknown options",
		);
	}
	validateNullishOption(descriptor.options.nullish);
	if (descriptor.factory === "set") {
		if (
			descriptor.options.mode !== undefined &&
			descriptor.options.mode !== "jaccard" &&
			descriptor.options.mode !== "overlap"
		) {
			throw new Error("factory set matcher descriptor has invalid mode");
		}
		if (
			descriptor.options.normalize !== undefined &&
			typeof descriptor.options.normalize !== "boolean"
		) {
			throw new Error("factory set matcher descriptor has invalid normalize");
		}
	}
	if (descriptor.factory === "array") {
		const mode = descriptor.options.mode;
		if (
			mode !== "bipartite" &&
			mode !== "any" &&
			mode !== "all" &&
			mode !== "ordered"
		) {
			throw new Error("factory array matcher descriptor has invalid mode");
		}
	}
	if (descriptor.factory === "custom") {
		if (
			typeof descriptor.options.name !== "string" ||
			descriptor.options.name.trim().length === 0
		) {
			throw new Error("factory custom matcher descriptor requires a name");
		}
	}
	if (Array.isArray(descriptor.children)) {
		for (const child of descriptor.children) {
			validateMatcherDescriptorOptions(child);
		}
	} else if (descriptor.children && typeof descriptor.children === "object") {
		for (const child of Object.values(descriptor.children)) {
			validateMatcherDescriptorOptions(child);
		}
	}
	if (Array.isArray(descriptor.entries)) {
		for (const entry of descriptor.entries) {
			if (!entry.descriptor) continue;
			if (descriptor.factory === "by" && entry.key === "extractor") {
				validateExtractorDescriptorOptions(entry.descriptor);
			} else {
				validateMatcherDescriptorOptions(entry.descriptor);
			}
		}
	}
}

function projectCustomExtractor(
	extractor: RuntimeExtractor,
): Record<string, unknown> {
	const descriptor = descriptorOf(extractor);
	const provenance = factoryProvenance(extractor);
	const projected = descriptor
		? projectDescriptor(descriptor, "factory field extractor")
		: {};
	const builtInDeclaration =
		provenance !== undefined &&
		provenance.thresholdExplicit === undefined &&
		Object.keys(provenance.options).length === 0 &&
		(provenance.factory === "identity" ||
			provenance.factory === "numbers" ||
			provenance.factory === "stem" ||
			provenance.factory === "tokens" ||
			provenance.factory === "identifiers" ||
			provenance.factory === "identifierStem") &&
		extractor.prepare === undefined;
	return builtInDeclaration
		? projected
		: {
				...projected,
				source: extractor.toString(),
				...(extractor.prepare
					? { prepareSource: extractor.prepare.toString() }
					: {}),
			};
}

/** Project one branded rule without preparing or executing it as an explicit,
 * JSON-safe factory declaration. */
function projectFactoryRule(declaration: Record<string, unknown>): unknown {
	const matcher = declaration.matcher as AnyFieldMatcher;
	const extractor = declaration.extractor as RuntimeExtractor | undefined;
	const matcherDescriptor =
		matcher && typeof matcher === "object" ? descriptorOf(matcher) : undefined;
	if (matcherDescriptor !== undefined) {
		// Check malformed option containers before the resolver dereferences them.
		projectDescriptor(matcherDescriptor, "factory field matcher");
	}
	if (extractor) {
		const extractorDescriptor = descriptorOf(extractor);
		if (extractorDescriptor !== undefined) {
			projectDescriptor(extractorDescriptor, "factory field extractor");
		}
	}
	const resolved = resolveFactoryParts(declaration);
	if (matcherDescriptor === undefined) {
		throw new Error("factory field matcher requires a factory descriptor");
	}
	validateMatcherDescriptorOptions(matcherDescriptor);
	const matcherProvenance = factoryProvenance(matcher);
	const matcherProjection = {
		...projectDescriptor(matcherDescriptor, "factory field matcher"),
		...(matcherProvenance === undefined
			? {
					source: matcher.compare.toString(),
					...(matcher.prepare
						? { prepareSource: matcher.prepare.toString() }
						: {}),
				}
			: {}),
	};
	const projected: FactoryDeclarationProjection = {
		type: "factory",
		matcher: matcherProjection,
		...(extractor === undefined
			? {}
			: { extractor: projectCustomExtractor(extractor) }),
		...(declaration.threshold === undefined
			? {}
			: { threshold: resolved.threshold }),
	};
	return projected;
}

function projectFeatureDeclaration(rule: FieldFeatureRule): unknown {
	return isFactoryDeclaration(rule)
		? projectFactoryRule(toFactoryDeclarationRecord(rule))
		: // Legacy feature declarations intentionally retain their historical
			// function serialization and object shape byte-for-byte.
			rule;
}

/** Canonical serializable field declaration used by fingerprints and contract
 * snapshots. Legacy declarations pass through unchanged; branded factories
 * serialize as explicit JSON-safe factory descriptors. */
export function projectFieldComparisonDeclaration(
	comparison: FieldComparison,
): unknown {
	if (isFactoryDeclaration(comparison)) {
		return projectFactoryRule(toFactoryDeclarationRecord(comparison));
	}
	if (
		typeof comparison === "object" &&
		comparison !== null &&
		!Array.isArray(comparison) &&
		"type" in comparison &&
		comparison.type === "features" &&
		"features" in comparison &&
		typeof comparison.features === "object" &&
		comparison.features !== null &&
		!Array.isArray(comparison.features)
	) {
		return {
			...comparison,
			features: Object.fromEntries(
				Object.entries(comparison.features).map(([feature, rule]) => [
					feature,
					projectFeatureDeclaration(rule),
				]),
			),
		};
	}
	return comparison;
}

function finiteThresholdIssue(
	threshold: unknown,
): "threshold must be finite" | undefined {
	return threshold !== undefined &&
		(typeof threshold !== "number" || !Number.isFinite(threshold))
		? "threshold must be finite"
		: undefined;
}

/** Static diagnostics for field references in a stability spec. */
export function stabilitySpecDiagnostics(
	spec: Pick<StabilitySpec, "fields" | "identity" | "compare" | "partition">,
): { issues: string[]; warnings: string[] } {
	const fields = spec.fields ?? {};
	const issues: string[] = [];
	const requireField = (consumer: string, field: string): void => {
		if (!Object.hasOwn(fields, field)) {
			issues.push(
				`${consumer} field "${field}" is not declared in stability.fields`,
			);
		}
	};
	const diagnoseFactory = (
		label: string,
		declaration: Record<string, unknown>,
		feature: boolean,
	): void => {
		try {
			if (feature) {
				projectFeatureDeclaration(declaration as unknown as FieldFeatureRule);
			} else {
				projectFieldComparisonDeclaration(
					declaration as unknown as FieldComparison,
				);
			}
			const matcher = declaration.matcher as RuntimeMatcher;
			const descriptor = descriptorOf(matcher);
			const usesEmbedding = descriptorHasFactory(descriptor, "embedding");
			if (usesEmbedding && !hasDeferredMatcher(matcher)) {
				issues.push(
					`${label} embedding matcher must be genuinely deferred; prebound embedding resources (embedder/cache) and copied deferred brands are not allowed in stability field declarations`,
				);
			} else if (
				!usesEmbedding &&
				matcher[deferredEmbeddingMatcherBrand] === true
			) {
				issues.push(
					`${label} non-embedding matcher must not carry the deferred embedding brand`,
				);
			}
		} catch (error) {
			issues.push(
				`${label} ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	// Составной режим: features непусты, extractor — built-in имя или fn,
	// rule — известный механизм или fn.
	for (const [field, declaration] of Object.entries(fields)) {
		if (isFactoryDeclaration(declaration)) {
			diagnoseFactory(
				`field "${field}"`,
				toFactoryDeclarationRecord(declaration),
				false,
			);
			continue;
		}
		if (
			typeof declaration !== "object" ||
			declaration === null ||
			Array.isArray(declaration) ||
			!("type" in declaration) ||
			declaration.type !== "features"
		) {
			try {
				resolveFieldRule(declaration);
				if (typeof declaration === "object" && declaration !== null) {
					const thresholdIssue = finiteThresholdIssue(
						(declaration as { threshold?: unknown }).threshold,
					);
					if (thresholdIssue) issues.push(`field "${field}" ${thresholdIssue}`);
				}
			} catch (error) {
				issues.push(
					`field "${field}" ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			continue;
		}
		const features = (declaration as FieldFeaturesRule).features;
		if (
			features === undefined ||
			features === null ||
			typeof features !== "object" ||
			Array.isArray(features) ||
			Object.keys(features).length === 0
		) {
			issues.push(
				`field "${field}" declares type "features" without any feature rules`,
			);
			continue;
		}
		for (const [feature, rule] of Object.entries(features)) {
			if (isFactoryDeclaration(rule)) {
				diagnoseFactory(
					`field "${field}" feature "${feature}"`,
					toFactoryDeclarationRecord(rule),
					true,
				);
				continue;
			}
			const legacy = rule as LegacyFieldFeatureRule;
			const extract = legacy?.extract;
			if (
				!(
					typeof extract === "function" ||
					extract === "numbers" ||
					extract === "stem" ||
					extract === "tokens" ||
					extract === "identifiers" ||
					extract === "identifierStem"
				)
			) {
				issues.push(
					`field "${field}" feature "${feature}" references unknown extractor ${JSON.stringify(extract)} (built-ins: "numbers", "stem", "tokens", "identifiers", "identifierStem"; or a custom function)`,
				);
			}
			const mechanism = legacy?.rule;
			if (
				!(
					typeof mechanism === "function" ||
					mechanism === "exact" ||
					mechanism === "normalized" ||
					mechanism === "embedding" ||
					mechanism === "set"
				)
			) {
				issues.push(
					`field "${field}" feature "${feature}" has unknown rule ${JSON.stringify(mechanism)}`,
				);
			}
			const thresholdIssue = finiteThresholdIssue(legacy?.threshold);
			if (thresholdIssue) {
				issues.push(`field "${field}" feature "${feature}" ${thresholdIssue}`);
			}
		}
	}
	if (typeof spec.identity === "string")
		requireField("identity", spec.identity);
	for (const [field, override] of Object.entries(spec.compare ?? {})) {
		requireField("compare", field);
		if (override === "reference") continue;
		if (
			override === null ||
			typeof override !== "object" ||
			Array.isArray(override) ||
			Object.keys(override).some(
				(key) => key !== "threshold" && key !== "type",
			) ||
			("type" in override && override.type !== "reference")
		) {
			issues.push(
				`compare override for field "${field}" may only override threshold`,
			);
		} else {
			const thresholdIssue = finiteThresholdIssue(override.threshold);
			if (thresholdIssue) {
				issues.push(`compare override for field "${field}" ${thresholdIssue}`);
			}
		}
	}
	if (spec.partition && !("extract" in spec.partition)) {
		requireField("partition", "kind");
		const clusterBy = Array.isArray(spec.partition.clusterBy)
			? spec.partition.clusterBy
			: [spec.partition.clusterBy];
		for (const field of clusterBy) requireField("partition clusterBy", field);
	}
	return { issues, warnings: [] };
}

export interface DerivedComparisonOptions {
	/** Per-field cosine kernels over field VALUES (prepareCompareMatcher
	 * builds them: one embedder batch per embedding field). Ключ — имя
	 * поля; отсутствие ключа → честный fallback normalized equality. */
	embeddingFields?: Record<string, (av: unknown, bv: unknown) => number>;
	/** Per-(field, feature) cosine kernels over EXTRACTED feature values
	 * (composite "features" mode; one embedder batch per embedding
	 * feature in prepareCompareMatcher). Отсутствие ключа → тот же
	 * normalized-equality fallback по извлечённому значению. */
	embeddingFeatures?: Record<
		string,
		Record<string, (xv: unknown, yv: unknown) => number>
	>;
	embeddingThreshold?: number;
	/** Порог Jaccard для set-полей (default 0.5 — частичное пересечение
	 * evidence между ранами — норма). */
	setThreshold?: number;
}

type DerivedFieldEntry = { field: string } & ResolvedFieldRule;

function resolveDerivedFieldEntry(
	field: string,
	comparison: FieldComparison,
	options?: { embeddingThreshold?: number; setThreshold?: number },
): DerivedFieldEntry {
	const resolved = resolveFieldRule(comparison, options);
	const entry = { field, ...resolved };
	const runtime = runtimeRuleOf(resolved);
	return runtime ? withRuntimeRule(entry, runtime) : entry;
}

export function deriveFromCompare(
	compare: Record<string, FieldComparison>,
	options?: DerivedComparisonOptions,
): DerivedComparison {
	return deriveFromCompareEntries(compare, options);
}

function deriveFromCompareEntries(
	compare: Record<string, FieldComparison>,
	options: DerivedComparisonOptions | undefined,
	preparedEntries?: DerivedFieldEntry[],
): DerivedComparison {
	// Нормализация записей: строка → {type}, fn → {type: fn}, объект —
	// явный type + threshold override (owner 2026-11-21: per-field настройка).
	const entries =
		preparedEntries ??
		Object.entries(compare).map(([field, comparison]) =>
			resolveDerivedFieldEntry(field, comparison, options),
		);
	// Признак составного поля: extract → сравнение своим механизмом. Общий
	// источник с matchFeatures (owner 2026-11-24) — scoreResolvedFeature.
	const evaluateFeature = (
		field: string,
		feature: ResolvedFieldFeature,
		av: unknown,
		bv: unknown,
		a: StabilityItem,
		b: StabilityItem,
	): DetailedMatchResult =>
		evaluateResolvedFeature(
			feature,
			av,
			bv,
			a,
			b,
			options?.embeddingFeatures?.[field]?.[feature.feature],
		);
	const scoreOf = (
		field: string,
		entry: ResolvedFieldRule,
		av: unknown,
		bv: unknown,
		a: StabilityItem,
		b: StabilityItem,
	): number => {
		const { type } = entry;
		if (typeof type === "function") return type(a, b);
		const runtime = runtimeRuleOf(entry);
		if (runtime) {
			return evaluateRuntimeRule(
				runtime,
				av,
				bv,
				a,
				b,
				options?.embeddingFields?.[field],
				entry.threshold,
			).score;
		}
		return scorePrimitiveKind(type, av, bv, options?.embeddingFields?.[field]);
	};
	const fieldScores = (a: StabilityItem, b: StabilityItem): FieldScoreEntry[] =>
		entries.map((entry) => {
			const { field, type, threshold, features } = entry;
			const av =
				a.fields && Object.hasOwn(a.fields, field)
					? a.fields[field]
					: undefined;
			const bv =
				b.fields && Object.hasOwn(b.fields, field)
					? b.fields[field]
					: undefined;
			const runtime = runtimeRuleOf(entry);
			if (
				typeof type !== "function" &&
				runtime?.explicitNullish === undefined &&
				(av === undefined || av === null) &&
				(bv === undefined || bv === null)
			) {
				return {
					field,
					type,
					threshold: 1,
					score: 1,
					notApplicable: true,
				};
			}
			if (runtime?.factory) {
				const result = evaluateRuntimeRule(
					runtime,
					av,
					bv,
					a,
					b,
					options?.embeddingFields?.[field],
					threshold,
				);
				const effectiveThreshold =
					runtime.thresholdOverride !== undefined
						? runtime.thresholdOverride
						: runtime.isComposite && runtime.needsExplicitPassed
							? result.threshold
							: threshold;
				const effectivePassed = result.notApplicable
					? true
					: runtime.thresholdOverride !== undefined
						? result.score >= effectiveThreshold
						: runtime.isComposite
							? result.passed
							: result.score >= effectiveThreshold;
				let featureScores: FieldFeatureScoreEntry[] | undefined;
				if (result.features && runtime.isComposite) {
					featureScores = Object.entries(result.features).map(([key, feat]) => {
						const meta = runtime.directFeatureMeta?.get(key);
						const extractName = meta
							? resolveFeatureExtractor(meta.extract).name
							: key;
						const featureType =
							meta?.type ?? makeSyntheticTypeDisplay("custom");
						return {
							feature: key,
							extract: extractName,
							type: featureType,
							threshold: feat.threshold,
							score: feat.score,
							...(feat.notApplicable ? { notApplicable: true } : {}),
							...(runtime.needsExplicitPassed ? { passed: feat.passed } : {}),
						};
					});
				}
				const includePassed =
					!result.notApplicable &&
					(runtime.needsExplicitPassed ||
						(featureScores !== undefined &&
							effectivePassed !==
								featureScores
									.filter((f) => !f.notApplicable)
									.every((f) => f.score >= f.threshold)));
				return {
					field,
					type,
					threshold: result.notApplicable
						? result.threshold
						: effectiveThreshold,
					score: result.score,
					...(result.notApplicable ? { notApplicable: true } : {}),
					...(includePassed ? { passed: effectivePassed } : {}),
					...(featureScores ? { features: featureScores } : {}),
				};
			}
			if (type === "features" && features !== undefined) {
				const featureScores: FieldFeatureScoreEntry[] = features.map(
					(feature) => {
						const result = evaluateFeature(field, feature, av, bv, a, b);
						return {
							feature: feature.feature,
							extract: resolveFeatureExtractor(feature.extract).name,
							type: feature.type,
							threshold: feature.threshold,
							score: result.score,
							...(result.notApplicable ? { notApplicable: true } : {}),
						};
					},
				);
				const applicable = featureScores.filter(
					(feature) => !feature.notApplicable,
				);
				if (applicable.length === 0 && featureScores.length > 0) {
					return {
						field,
						type,
						threshold: 1,
						score: 1,
						notApplicable: true,
						features: featureScores,
					};
				}
				return {
					field,
					type,
					threshold,
					// Score поля — min признаковых (AND-гейт читается и в метрике).
					score:
						applicable.length === 0
							? 1
							: Math.min(...applicable.map((feature) => feature.score)),
					features: featureScores,
				};
			}
			return {
				field,
				type,
				threshold,
				score: scoreOf(field, entry, av, bv, a, b),
			};
		});
	return {
		fields: entries,
		fieldScores,
		kernel: (a, b) => {
			const scores = fieldScores(a, b).filter((entry) => !entry.notApplicable);
			if (scores.length === 0) return 1;
			return (
				scores.reduce((sum, entry) => sum + entry.score, 0) / scores.length
			);
		},
		match: (a, b) => fieldScores(a, b).every(fieldScoreEntryPasses),
	};
}

// ---------- built-in kernels ----------

export function exactKernel(a: StabilityItem, b: StabilityItem): number {
	return itemText(a) === itemText(b) ? 1 : 0;
}

export function normalizedKernel(a: StabilityItem, b: StabilityItem): number {
	return normalizedEquals(itemText(a), itemText(b)) ? 1 : 0;
}

// The legacy export is the shared implementation itself, not a second text
// normalizer. Existing probe declarations continue to import it from runtime.
export { normalizeText };

/** Cosine similarity for embedding vectors (kernel over vectors). */
export function cosineKernel(a: number[], b: number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i++) {
		dot += (a[i] ?? 0) * (b[i] ?? 0);
		na += (a[i] ?? 0) ** 2;
		nb += (b[i] ?? 0) ** 2;
	}
	if (na === 0 || nb === 0) return 0;
	return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export type Embedder = (texts: string[]) => Promise<number[][]>;
export type { EmbedderInput };

/** Persisted embedding vectors (owner WRITE-perf, 25.11.2026): the first
 * computation pays the embedder and stores the vectors; every later derive
 * (recompute, hook re-run) reuses them — NO embedder call on recompute, and
 * the report becomes deterministic (the hosted embedder jitters ~1e-4 between
 * batches, pitfall embeddings--api-jitter). The cache is scoped to ONE
 * embedder identity by its implementation (see embedding-cache.ts); the
 * prepare* functions only see load/store over texts. */
export interface EmbeddingVectorCache {
	load(texts: string[]): Promise<Map<string, number[]>>;
	store(
		entries: ReadonlyArray<{ text: string; vector: number[] }>,
	): Promise<void>;
}

// ---------- result structures ----------

export interface RunOutcome {
	runId: string;
	status: string;
	result: unknown;
	cost?: number;
	durationMs?: number;
	retries?: number;
	errorAttempts?: number;
	runawayAttempts?: number;
}

export interface FieldPresenceEntry {
	field: string;
	type: ResolvedFieldType;
	threshold: number;
	present: number;
	runs: number;
	rate: number;
}

export interface StabilityReport {
	passAt1: number;
	passAtM: number;
	/** pass@1 − pass^m — the instability itself (τ-bench gap). */
	gap: number;
	itemsTotal: number;
	stableCount: number;
	flakyCount: number;
	neverCount: number;
	/** Flaky items with their per-run presence, most unstable first. */
	flaky: Array<{ id: string; text: string; present: number; runs: number }>;
	/** Per-field stability (только при compare-спеке): среднее сходство
	 * лучших пар по каждому полю — где именно живёт нестабильность. */
	fieldStability?: Array<{
		field: string;
		type: ResolvedFieldType;
		mean: number;
		/** Between-runs axis (owner @263): mean share of reps equal to the
		 *  entity's majority value, over the partition compare universe
		 *  (zone entities). Absent = no ok field-based partition → n/a. */
		majorityAgreement?: number;
		/** Vs-golden axis (owner @263): gate pass rate / mean gate score
		 *  across reps vs the golden reference (zone targets only).
		 *  null = measured-but-no-data; absent = no golden bound. */
		goldenPassRate?: number | null;
		goldenMeanScore?: number | null;
	}>;
	/** Per-field presence over every universe-cluster × done-run pair. */
	fieldPresence?: FieldPresenceEntry[];
	/** Label-free partition stability, independent from item match/compare. */
	partitionReport?: PartitionReport;
	/** Mean pairwise kernel similarity across done runs (U-statistic). */
	meanPairwiseSimilarity: number | null;
	identicalPairs: number;
	totalPairs: number;
	infra: {
		done: number;
		error: number;
		retries: number;
		errorAttempts: number;
		runawayAttempts: number;
		totalCost: number;
		durationMs: { min: number; max: number; avg: number } | null;
	};
}

/** Normalize/sort an array of strings for order-insensitive comparison. */
function keyOf(items: StabilityItem[]): string[] {
	return [...new Set(items.map((item) => item.id))].sort();
}

function similarityMatrix(
	runs: StabilityItem[][],
	kernel: SimilarityKernel,
	fieldScores?: DerivedComparison["fieldScores"],
): {
	mean: number;
	identical: number;
	total: number;
	fieldMeans: Array<{ field: string; type: ResolvedFieldType; mean: number }>;
} {
	let total = 0;
	let identical = 0;
	let sum = 0;
	const fieldSums = new Map<
		string,
		{ type: ResolvedFieldType; sum: number; count: number }
	>();
	const recordField = (
		field: string,
		type: ResolvedFieldType,
		score: number,
	) => {
		const entry = fieldSums.get(field) ?? { type, sum: 0, count: 0 };
		entry.sum += score;
		entry.count += 1;
		fieldSums.set(field, entry);
	};
	for (let i = 0; i < runs.length; i++) {
		for (let j = i + 1; j < runs.length; j++) {
			const a = runs[i] ?? [];
			const b = runs[j] ?? [];
			total += 1;
			const maxLen = Math.max(a.length, b.length);
			if (maxLen === 0) {
				identical += 1;
				sum += 1;
				continue;
			}
			const scoreDirection = (
				from: StabilityItem[],
				to: StabilityItem[],
			): number => {
				if (from.length === 0 || to.length === 0) return 0;
				let acc = 0;
				for (const x of from) {
					let best = -1;
					let bestPartner: StabilityItem | undefined;
					for (const y of to) {
						const score = kernel(x, y);
						if (score > best) {
							best = score;
							bestPartner = y;
						}
					}
					// Per-field диагностика: сходство лучшей пары по полям.
					if (fieldScores && bestPartner) {
						for (const entry of fieldScores(x, bestPartner)) {
							recordField(entry.field, entry.type, entry.score);
						}
					}
					acc += Math.max(0, best);
				}
				return acc / from.length;
			};
			const score = (scoreDirection(a, b) + scoreDirection(b, a)) / 2;
			sum += score;
			if (score === 1) identical += 1;
		}
	}
	return {
		mean: total === 0 ? 1 : sum / total,
		identical,
		total,
		fieldMeans: [...fieldSums.entries()].map(([field, entry]) => ({
			field,
			type: entry.type,
			mean: entry.count === 0 ? 1 : entry.sum / entry.count,
		})),
	};
}

/** Entry-level pass: единая точка семантики гейта (match в deriveFromCompare
 * и presence в computeFieldPresence обязаны согласовываться). Composite —
 * AND-гейт по признакам; остальные — score ≥ threshold (гейты с threshold 1
 * сводятся к score === 1). */
export function fieldScoreEntryPasses(entry: FieldScoreEntry): boolean {
	if (entry.notApplicable) return true;
	if (typeof entry.passed === "boolean") return entry.passed;
	if (entry.features !== undefined) {
		const applicable = entry.features.filter(
			(feature) => !feature.notApplicable,
		);
		return applicable.every((feature) =>
			typeof feature.passed === "boolean"
				? feature.passed
				: feature.score >= feature.threshold,
		);
	}
	return entry.score >= entry.threshold;
}

function computeFieldPresence(
	clusters: ReadonlyArray<{ rep: StabilityItem }>,
	runItems: readonly StabilityItem[][],
	derived: DerivedComparison | undefined,
): FieldPresenceEntry[] | undefined {
	if (!derived) return undefined;
	const totals = new Map<
		string,
		{
			type: ResolvedFieldType;
			threshold: number;
			present: number;
			runs: number;
		}
	>(
		derived.fields.map(({ field, type, threshold }) => [
			field,
			{ type, threshold, present: 0, runs: 0 },
		]),
	);
	for (const cluster of clusters) {
		for (const candidates of runItems) {
			const passes = new Map<string, boolean>();
			for (const candidate of candidates) {
				for (const entry of derived.fieldScores(cluster.rep, candidate)) {
					passes.set(
						entry.field,
						(passes.get(entry.field) ?? false) || fieldScoreEntryPasses(entry),
					);
				}
			}
			for (const { field, threshold } of derived.fields) {
				const total = totals.get(field);
				if (!total) continue;
				total.runs += 1;
				if (passes.get(field) ?? false) total.present += 1;
			}
		}
	}
	return derived.fields.map(({ field }) => {
		const total = totals.get(field);
		if (!total) throw new Error(`missing field presence state for ${field}`);
		return {
			field,
			type: total.type,
			threshold: total.threshold,
			present: total.present,
			runs: total.runs,
			rate: total.runs === 0 ? 1 : total.present / total.runs,
		};
	});
}

/** One matcher-aligned entity across runs. `itemsByRun` records the actual
 * item from each run, so many-to-one cases remain measurable explicitly. */
export interface AlignedStabilityCluster {
	rep: StabilityItem;
	runMask: boolean[];
	/** Every item from this run assigned to the same matcher entity. */
	itemsByRun: StabilityItem[][];
}

/** Build the shared cross-run entity clusters from the probe's matcher. */
export function buildAlignedItemClusters(
	itemLists: readonly StabilityItem[][],
	match: (a: StabilityItem, b: StabilityItem) => boolean,
	runCount: number,
): AlignedStabilityCluster[] {
	const clusters: AlignedStabilityCluster[] = [];
	for (const [runIndex, items] of itemLists.entries()) {
		for (const item of items) {
			const found = clusters.find((cluster) => match(item, cluster.rep));
			if (found) {
				found.runMask[runIndex] = true;
				const runItems = found.itemsByRun[runIndex] ?? [];
				runItems.push(item);
				found.itemsByRun[runIndex] = runItems;
			} else {
				const runMask = Array.from({ length: runCount }, () => false);
				runMask[runIndex] = true;
				const itemsByRun = Array.from(
					{ length: runCount },
					() => [] as StabilityItem[],
				);
				itemsByRun[runIndex] = [item];
				clusters.push({ rep: item, runMask, itemsByRun });
			}
		}
	}
	return clusters;
}

/** Between-runs majority agreement per field (owner @263): over the
 *  partition compare universe (entities of the partition `of` kind — zones,
 *  never group reference rows), each entity's per-rep value is the first
 *  matched item's field value (the same convention as itemAnalysis cells);
 *  agreement = share of reps equal to the entity's majority value, averaged
 *  over entities with a measurable value. Data-first: the universe kind is
 *  the probe's partition.of, never a hardcoded literal. */
export function computeMajorityAgreement(
	clusters: ReadonlyArray<AlignedStabilityCluster>,
	fields: DerivedComparison["fields"],
	partitionOf: string,
): Map<string, number> {
	const universe = clusters.filter(
		(cluster) => cluster.rep.fields.kind === partitionOf,
	);
	const out = new Map<string, number>();
	for (const { field } of fields) {
		let sum = 0;
		let entities = 0;
		for (const cluster of universe) {
			const values = cluster.itemsByRun.map((items) => {
				const value = items[0]?.fields[field];
				return value == null ? null : String(value);
			});
			const counts = new Map<string, number>();
			for (const value of values)
				if (value != null) counts.set(value, (counts.get(value) ?? 0) + 1);
			let majorityCount = 0;
			for (const count of counts.values())
				if (count > majorityCount) majorityCount = count;
			// No measurable value in any rep → the entity contributes nothing
			// (honest: agreement is undefined, never a fake 0 or 1).
			if (majorityCount === 0 || values.length === 0) continue;
			sum += majorityCount / values.length;
			entities += 1;
		}
		if (entities > 0) out.set(field, sum / entities);
	}
	return out;
}

/** One between-runs VALUE cluster of a field (owner @310): the raw-values
 *  universe is values, never entities and never a golden anchor. `value` is
 *  the canonical display (majority surface form, ties → first-seen max —
 *  the same convention as the mapper's majorityOfValues); `cells` carry the
 *  surface form of the value in each rep (first cluster member in run
 *  order), null = the value is absent from that rep. */
export interface BetweenValueCluster {
	value: string;
	cells: { rep: number; value: string | null }[];
}

/** Between-runs raw value universe (owner @310: «в between runs мы показываем
 *  все значения … и относительно этого смотрим»; @341/@344 R81: ALL output
 *  entities, NO hardcoded kind filter): per compare field, cluster the UNION
 *  of per-rep field values — INCLUDING run-only values — with the prepared
 *  matcher's per-field gate (cosine ≥ threshold for embedding fields,
 *  AND-gate over features, exact equality for exact fields). One row per
 *  value cluster: two entities sharing a name value in different groups are
 *  ONE name row (the entity instability lives in By item / Partition).
 *  Greedy first-match in run order — the same alignment convention as
 *  buildAlignedItemClusters, reusing the prepared matcher (no embedder call).
 *  The universe is EVERY item the probe itemizer emits (zone, group, any
 *  future kind) — data-first from the probe declaration; the partition.of
 *  kind governs the Partition tab + majorityAgreement axis, never this value
 *  universe. A missing field contributes nothing (never an empty value).
 *  Rows sort by presence desc, then first-seen order (deterministic). */
export function computeBetweenValueClusters(
	reps: ReadonlyArray<{ rep: number; items: readonly StabilityItem[] }>,
	derived: DerivedComparison,
): Record<string, BetweenValueCluster[]> {
	const out: Record<string, BetweenValueCluster[]> = {};
	for (const { field } of derived.fields) {
		const clusters: Array<{
			rep: StabilityItem;
			members: Array<{ rep: number; value: string }>;
		}> = [];
		for (const { rep, items } of reps) {
			for (const item of items) {
				const raw = item.fields[field];
				if (raw == null) continue;
				const value = String(raw);
				const found = clusters.find((cluster) => {
					const entry = derived
						.fieldScores(item, cluster.rep)
						.find((e) => e.field === field);
					return (
						entry !== undefined &&
						!entry.notApplicable &&
						fieldScoreEntryPasses(entry)
					);
				});
				if (found) found.members.push({ rep, value });
				else clusters.push({ rep: item, members: [{ rep, value }] });
			}
		}
		const rows = clusters.map((cluster, index) => {
			const counts = new Map<string, number>();
			for (const member of cluster.members)
				counts.set(member.value, (counts.get(member.value) ?? 0) + 1);
			let value = cluster.members[0]?.value ?? "";
			let best = 0;
			for (const [surface, count] of counts)
				if (count > best) {
					best = count;
					value = surface;
				}
			const cells = reps.map(({ rep }) => ({
				rep,
				value: cluster.members.find((m) => m.rep === rep)?.value ?? null,
			}));
			return {
				value,
				cells,
				present: cells.filter((cell) => cell.value != null).length,
				index,
			};
		});
		rows.sort((a, b) => b.present - a.present || a.index - b.index);
		Object.defineProperty(out, field, {
			value: rows.map(({ value, cells }) => ({ value, cells })),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return out;
}

export function computeStability(
	outcomes: RunOutcome[],
	spec: StabilitySpec & { derived?: DerivedComparison },
): StabilityReport {
	// Приоритет: pre-derived matcher (единая проводка через
	// prepareCompareMatcher — embedding-поля уже на батч-косинусе) →
	// compare (поля, derive без embedder'а — честный fallback) →
	// match (кастом) → дефолт id.
	const compareRules = spec.fields ? resolveCompareRules(spec) : undefined;
	const derived =
		spec.derived ??
		(compareRules ? deriveFromCompare(compareRules) : undefined);
	const kernel: SimilarityKernel =
		derived?.kernel ??
		(typeof spec.kernel === "function"
			? spec.kernel
			: spec.kernel === "exact"
				? exactKernel
				: normalizedKernel);
	const match = derived?.match ?? spec.match ?? ((a, b) => a.id === b.id);
	const done = outcomes.filter((outcome) => outcome.status === "done");
	const itemLists = done.map((outcome) =>
		spec.items(outcome.result).map((fields) => toStabilityItem(fields, spec)),
	);

	// Кластеры «тот же айтем» по пробовой match-функции (owner 2026-11-20:
	// «у каждого случая своя проверка — одна функция, остальное само»):
	// жадно, в порядке ранов — айтем присоединяется к кластеру, если match
	// его представителю; presence кластера = число ранов, где он встретился.
	// Представитель кластера — ПОЛНЫЙ айтем (с fields): match сравнивает по
	// полям, усечённый {id, text} ломал бы field-правила (баг, пойман тестом).
	const clusters = buildAlignedItemClusters(itemLists, match, done.length);
	const universe = new Map<
		string,
		{ repId: string; text: string; present: number }
	>();
	// Ключ — индекс кластера, НЕ rep.id: два разных aligned-кластера с
	// одинаковым rep.id (одно имя, разные группы) перезаписывали друг друга
	// и завышали pass@1 (вскрылось при identity join-all 2026-11-24).
	for (const [index, cluster] of clusters.entries()) {
		universe.set(String(index), {
			repId: cluster.rep.id,
			text: itemText(cluster.rep),
			present: cluster.runMask.filter(Boolean).length,
		});
	}
	const total = universe.size;
	const stable = [...universe.values()].filter(
		(entry) => entry.present === done.length,
	).length;
	const never = [...universe.values()].filter(
		(entry) => entry.present === 0,
	).length;
	const flaky = [...universe.values()]
		.filter((entry) => entry.present > 0 && entry.present < done.length)
		.map((entry) => ({
			id: entry.repId,
			text: entry.text,
			present: entry.present,
			runs: done.length,
		}))
		.sort((a, b) => a.present - b.present);
	const passAt1 =
		total === 0 || done.length === 0
			? 1
			: [...universe.values()].reduce((sum, entry) => sum + entry.present, 0) /
				(total * done.length);
	const passAtM = total === 0 ? 1 : stable / total;

	const matrix = similarityMatrix(itemLists, kernel, derived?.fieldScores);
	const fieldPresence = computeFieldPresence(clusters, itemLists, derived);
	const partitionReport = spec.partition
		? computePartitionReport(done, spec.partition, {
				alignedClusters: clusters,
				declaredFields: new Set(Object.keys(spec.fields ?? {})),
				// Crisp-разрешение many-to-one (owner 2026-11-24): scorer — тот же
				// kernel, что и pairwise-метрика; события — данные partitionReport.
				itemScore: kernel,
				// Display-слой entity — общий itemText-derive платформы, никогда
				// bookkeeping composite identity (owner 2026-11-24).
				entityDisplay: itemText,
			})
		: undefined;

	const durations = outcomes
		.map((outcome) => outcome.durationMs)
		.filter((d): d is number => d !== undefined);
	// Dual-axis per-field stability (owner @263): the between-runs majority
	// axis is measured over the ok partition universe only — without a field
	// partition there is no declared compare universe → axis absent (n/a).
	const majorityAgreement =
		derived &&
		spec.partition &&
		"of" in spec.partition &&
		partitionReport?.status === "ok"
			? computeMajorityAgreement(clusters, derived.fields, spec.partition.of)
			: undefined;
	return {
		passAt1,
		passAtM,
		gap: passAt1 - passAtM,
		itemsTotal: total,
		stableCount: stable,
		flakyCount: flaky.length,
		neverCount: never,
		// Полный список — отчёт хранится как есть; top-N делает только
		// UI/CLI (owner rule 2026-11-23: никаких обрезок на уровне report).
		flaky,
		...(derived
			? {
					fieldStability: matrix.fieldMeans.map((field) => {
						const agreement = majorityAgreement?.get(field.field);
						return agreement === undefined
							? field
							: { ...field, majorityAgreement: agreement };
					}),
				}
			: {}),
		...(fieldPresence ? { fieldPresence } : {}),
		...(partitionReport ? { partitionReport } : {}),
		meanPairwiseSimilarity: matrix.total === 0 ? null : matrix.mean,
		identicalPairs: matrix.identical,
		totalPairs: matrix.total,
		infra: {
			done: done.length,
			error: outcomes.filter((outcome) => outcome.status === "error").length,
			retries: outcomes.reduce(
				(sum, outcome) => sum + (outcome.retries ?? 0),
				0,
			),
			errorAttempts: outcomes.reduce(
				(sum, outcome) => sum + (outcome.errorAttempts ?? 0),
				0,
			),
			runawayAttempts: outcomes.reduce(
				(sum, outcome) => sum + (outcome.runawayAttempts ?? 0),
				0,
			),
			totalCost: outcomes.reduce(
				(sum, outcome) => sum + (outcome.cost ?? 0),
				0,
			),
			durationMs:
				durations.length === 0
					? null
					: {
							min: Math.min(...durations),
							max: Math.max(...durations),
							avg: durations.reduce((a, b) => a + b, 0) / durations.length,
						},
		},
	};
}

/**
 * Kernel resolution: name → built-in. Legacy embedding kernel делает один
 * батч-вызов по itemText() группы; compare-спеки используют per-field batching
 * в prepareCompareMatcher.
 */
/** Default golden payload → the same bare fields object as stability.items. */
export function defaultGoldenItem(
	payload: unknown,
	itemKey: string,
): Record<string, unknown> {
	const record =
		payload && typeof payload === "object"
			? (payload as Record<string, unknown>)
			: {};
	const text = String(
		record.name ?? record.canonicalName ?? record.text ?? record.id ?? itemKey,
	);
	// Evidence источника: принимаем ОБЕ формы — sourceIds (массив) и
	// sourceId (одиночная строка, формат service-definition-golden.json).
	// Без этого set-гейт compare-спеки получает пустое множество у golden
	// и обнуляет матчинг (дефект 2026-11-21).
	const evidence = Array.isArray(record.sourceIds)
		? record.sourceIds.map(String)
		: typeof record.sourceId === "string"
			? [record.sourceId]
			: undefined;
	return {
		name: record.name ?? record.canonicalName ?? text,
		groupId: record.groupId ?? null,
		zoneId: record.zoneId ?? null,
		...(evidence ? { evidence } : {}),
	};
}

/** Golden-эталон пробы (привязка на уровне пробы): имя сета в журнальной
 * БД или golden-файл. */
export interface GoldenBinding {
	set?: string;
	file?: string;
	/** Golden payload → bare fields той же формы, что stability.items. */
	stabilityItemAdapter?: (
		payload: unknown,
		itemKey: string,
	) => Record<string, unknown>;
}

/**
 * Инвариант выравнивания golden ↔ compare-спека (owner 2026-11-21: «такого
 * быть не должно — это должно быть на чеке»): каждое поле, по которому проба
 * сверяет айтемы, обязано существовать у КАЖДОГО golden-айтема; для set-полей
 * — непустым массивом. Ловит рассогласование формата golden-файла и спеки
 * (дефект 2026-11-21: адаптер молча терял evidence, гейт обнулял матчинг).
 * fn-поля сравнивают айтемы целиком и поэтому не проверяются.
 */
export function goldenAlignmentIssues(
	items: readonly StabilityItem[],
	compare: Record<string, FieldComparison>,
): string[] {
	const issues: string[] = [];
	const fields = Object.entries(compare).map(([field, comparison]) => {
		const resolved = resolveFieldRule(comparison);
		return {
			field,
			...resolved,
			skipNullish: runtimeRuleOf(resolved)?.explicitNullish === "skip",
		};
	});
	for (const { field, type, skipNullish } of fields) {
		if (typeof type === "function" || skipNullish) continue;
		for (const item of items) {
			const value =
				item.fields && Object.hasOwn(item.fields, field)
					? item.fields[field]
					: undefined;
			if (value === undefined || value === null) {
				issues.push(
					`golden item "${itemText(item).slice(0, 60)}" has no compare field "${field}" (${type}) — the field gate would silently zero matching`,
				);
				continue;
			}
			if (type === "set" && (!Array.isArray(value) || value.length === 0)) {
				issues.push(
					`golden item "${itemText(item).slice(0, 60)}" has empty set field "${field}" — Jaccard would be 0 against every run item`,
				);
			}
		}
	}
	return issues;
}

/** Загрузка golden-айтемов по привязке: БД (approved-сет по имени) или файл
 * (массив | {services|items|cases: [...]}), через адаптер (defaultGoldenItem). */
export async function loadGoldenItems(
	binding: GoldenBinding,
	loadDbRows?: (
		setName: string,
	) => Promise<Array<{ item_key: string; payload_json: unknown }>>,
	spec: Pick<StabilitySpec, "identity" | "compare" | "fields"> = {},
): Promise<StabilityItem[]> {
	const adapt = binding.stabilityItemAdapter ?? defaultGoldenItem;
	const wrap = (payload: unknown, itemKey: string): StabilityItem =>
		toStabilityItem(adapt(payload, itemKey), spec, "golden");
	if (binding.set && loadDbRows) {
		const rows = await loadDbRows(binding.set);
		return rows.map((row) =>
			wrap(JSON.parse(String(row.payload_json)), String(row.item_key)),
		);
	}
	if (binding.file) {
		const { readFile } = await import("node:fs/promises");
		const parsed = JSON.parse(await readFile(binding.file, "utf8")) as unknown;
		const list: unknown[] = Array.isArray(parsed)
			? parsed
			: ((
					parsed as {
						services?: unknown[];
						items?: unknown[];
						cases?: unknown[];
					}
				).services ??
				(parsed as { items?: unknown[] }).items ??
				(parsed as { cases?: unknown[] }).cases ??
				[]);
		return list.map((payload, index) => wrap(payload, String(index)));
	}
	return [];
}

export interface GoldenReport {
	/** Per golden item: в скольких done-ранах нашёлся матч (presence). */
	items: Array<{ id: string; text: string; present: number; runs: number }>;
	/** Доля golden-айтемов, найденных во ВСЕХ ранах. */
	allRunsRate: number;
	/** Средняя доля покрытия golden по ранам (mean per-run match rate). */
	meanCoverage: number;
	minCoverage: number;
	maxCoverage: number;
	/** Flaky golden-айтемы (0 < presence < runs) — слепые зоны пробы. */
	flaky: Array<{ id: string; text: string; present: number; runs: number }>;
}

/** Golden-relative stability: покрытие golden-сета ранами одним match'ем. */
export function computeGoldenStability(
	outcomes: RunOutcome[],
	goldenItems: StabilityItem[],
	spec: Pick<
		StabilitySpec,
		"items" | "identity" | "compare" | "fields" | "match"
	>,
): GoldenReport {
	const match = spec.match ?? ((a, b) => a.id === b.id);
	const done = outcomes.filter((outcome) => outcome.status === "done");
	const runItems = done.map((outcome) =>
		spec.items(outcome.result).map((fields) => toStabilityItem(fields, spec)),
	);
	const items = goldenItems.map((golden) => {
		const present = runItems.filter((items) =>
			items.some((item) => match(golden, item)),
		).length;
		return {
			id: golden.id,
			text: itemText(golden),
			present,
			runs: done.length,
		};
	});
	const coverages = runItems.map((items) =>
		goldenItems.length === 0
			? 1
			: goldenItems.filter((golden) =>
					items.some((item) => match(golden, item)),
				).length / goldenItems.length,
	);
	const allRuns = items.filter((item) => item.present === item.runs).length;
	return {
		items,
		allRunsRate: items.length === 0 ? 1 : allRuns / items.length,
		meanCoverage:
			coverages.length === 0
				? 1
				: coverages.reduce((a, b) => a + b, 0) / coverages.length,
		minCoverage: coverages.length === 0 ? 1 : Math.min(...coverages),
		maxCoverage: coverages.length === 0 ? 1 : Math.max(...coverages),
		flaky: items
			.filter((item) => item.present > 0 && item.present < item.runs)
			.sort((a, b) => a.present - b.present),
	};
}

/**
 * Готовит sync-matcher для presence-кластеризации (owner 2026-11-20:
 * «зоны и т.д. по имени и через embedding»). Порядок выбора:
 * 1) spec.match (пробовая кастомная функция) — всегда побеждает;
 * 2) spec.kernel === "embedding" + embedder → cosine ≥ threshold по
 *    батч-векторам текстов (перефразы = один айтем);
 * 3) default: равенство id.
 */
export async function prepareMatch(
	spec: {
		match?: (a: StabilityItem, b: StabilityItem) => boolean;
		kernel?: StabilitySpec["kernel"];
	},
	embedder: EmbedderInput | undefined,
	texts: string[],
	threshold = 0.85,
	cache?: EmbeddingVectorCache,
): Promise<(a: StabilityItem, b: StabilityItem) => boolean> {
	if (spec.match) return spec.match;
	if (spec.kernel === "embedding" && embedder) {
		const kernel = await prepareKernel("embedding", embedder, texts, cache);
		return (a, b) => kernel(a, b) >= threshold;
	}
	return (a, b) => a.id === b.id;
}

async function prepareCosineValues(
	values: readonly unknown[],
	embedder: EmbedderInput,
	cache?: EmbeddingVectorCache,
): Promise<(left: unknown, right: unknown) => number> {
	// Each invocation owns its matcher and prepared context. Resolve adapters
	// through ./embedding-cache so identity stays independent of getDimensions().
	const resolvedEmbedder = resolveEmbedder(embedder);
	const matcher = embeddingMatcher<unknown>({
		embedder: resolvedEmbedder,
		...(cache === undefined ? {} : { cache }),
	});
	if (!matcher.prepare) {
		throw new Error("shared embedding matcher has no preparation hook");
	}
	const prepared = await matcher.prepare(values);
	return (left, right) =>
		matcher.compare(left, right, {
			prepared,
			values: prepared.texts,
		}).score;
}

export async function prepareKernel(
	kind: StabilitySpec["kernel"],
	embedder: EmbedderInput | undefined,
	texts: string[],
	cache?: EmbeddingVectorCache,
): Promise<SimilarityKernel> {
	if (typeof kind === "function") return kind;
	if (kind === "exact") return exactKernel;
	if (kind === "embedding") {
		if (!embedder) {
			throw new Error(
				"embedding kernel requires aqven.config resources.embedder (the project supplies the embedding model)",
			);
		}
		const compare = await prepareCosineValues(texts, embedder, cache);
		return (a, b) => compare(itemText(a), itemText(b));
	}
	return normalizedKernel;
}

/**
 * ЕДИНАЯ точка подготовки derived-matcher'а для compare-спеки
 * (2026-11-21: до этого matrix page и CLI передавали normalizedKernel как
 * «embeddingKernel» — embedding-поле работало только в drawer). По КАЖДОМУ
 * embedding-полю батчит эмбеддинги значений ЭТОГО поля по всем айтемам
 * (run + golden) один раз и возвращает derived, где embedding-поля
 * считаются настоящим cosine по своим векторам.
 */
export async function prepareCompareMatcher(
	compare: Record<string, FieldComparison>,
	embedder: EmbedderInput | undefined,
	items: readonly StabilityItem[],
	options?: {
		embeddingThreshold?: number;
		setThreshold?: number;
		/** Write-through vector cache (owner WRITE-perf): recompute reuses
		 * persisted embeddings instead of calling the embedder again. */
		cache?: EmbeddingVectorCache;
	},
): Promise<DerivedComparison> {
	const fields = Object.entries(compare).map(([field, comparison]) =>
		resolveDerivedFieldEntry(field, comparison, options),
	);
	const resolvedEmbedder = embedder ? resolveEmbedder(embedder) : undefined;
	const requireEmbedder = (what: string): Embedder => {
		if (!resolvedEmbedder) {
			throw new Error(
				`${what} requires aqven.config resources.embedder (the project supplies the embedding model)`,
			);
		}
		return resolvedEmbedder;
	};
	const prepareRule = async (
		runtime: RuntimeRule,
		fieldLabel: string,
		rawValues: unknown[],
	): Promise<void> => {
		const usesEmbedding =
			runtime.kind === "embedding" ||
			descriptorHasFactory(runtime.descriptor, "embedding");
		const hasDeferred = hasDeferredMatcher(runtime.matcher);
		if (
			!runtime.factory &&
			!usesEmbedding &&
			!hasDeferred &&
			!runtime.matcher.prepare &&
			!runtime.extractor.prepare
		) {
			return;
		}
		if (usesEmbedding && !hasDeferred) {
			if (runtime.factory) {
				throw new Error(
					`embedding field "${fieldLabel}" must use deferred embeddingMatcher(); field-prebound resources are not supported`,
				);
			}
		}
		if (hasDeferred) {
			const active = requireEmbedder(`embedding field "${fieldLabel}"`);
			runtime.matcher = asRuntimeMatcher(
				bindMatcher(runtime.matcher as unknown as FieldMatcher<unknown>, {
					embedder: active,
					...(options?.cache === undefined ? {} : { cache: options.cache }),
				}) as unknown as AnyFieldMatcher,
			);
		}
		const values = [
			...new Set(rawValues.map((value) => runtime.extractor(value))),
		];
		const prepare = runtime.matcher.prepare ?? runtime.extractor.prepare;
		const prepared = prepare ? await prepare(values) : undefined;
		runtime.context = { prepared, values };
	};
	for (const entry of fields) {
		const { field, type, features } = entry;
		const rawValues = items.flatMap((item) => {
			const value =
				item.fields && Object.hasOwn(item.fields, field)
					? item.fields[field]
					: undefined;
			return value === undefined || value === null ? [] : [value];
		});
		const runtime = runtimeRuleOf(entry);
		if (runtime) {
			await prepareRule(runtime, field, rawValues);
			continue;
		}
		if (type !== "features") continue;
		// Составной режим: embedding-признак векторизует ИЗВЛЕЧЁННОЕ значение
		// (stem и т.п.) — один батч на (поле, признак), как per-field выше.
		for (const feature of features ?? []) {
			const featureRuntime = runtimeRuleOf(feature);
			if (featureRuntime) {
				await prepareRule(
					featureRuntime,
					`${field}.${feature.feature}`,
					rawValues,
				);
			}
		}
	}
	return deriveFromCompareEntries(compare, options, fields);
}
