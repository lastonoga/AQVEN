/**
 * GLOSSARY — unified plain-language + ALGORITHM glossary (EN UI).
 * Single source for every metric tooltip (redesign-spec P3 / §2, R14).
 * 100% domain-agnostic across any probe schema, modality, or workflow.
 */

export type GlossaryEntry = { label: string; tip: string };

export const GLOSSARY = {
	coverage: {
		label: "Found from reference",
		tip: "Formula: Recall = matched / reference. Each reference item is matched 1-to-1 (bipartite) to at most one run stability item; every applicable field gate must pass (n/a fields are skipped, never penalized). Missing items are listed below.",
	},
	precision: {
		label: "Precision",
		tip: "Formula: Precision = matched / runItems. Share of produced stability items that passed every applicable 1-to-1 field gate against a reference item. Lower precision indicates extra or duplicate run-only items.",
	},
	goldenF1: {
		label: "Reference F1",
		tip: "Formula: F1 = 2 · P · R / (P + R) — harmonic mean of Precision (matched / runItems) and Recall (matched / reference).",
	},
	missingFromRun: {
		label: "Missing from run",
		tip: "Formula: Missing = reference − matched. Reference items for which no run stability item passed all applicable 1-to-1 field gates simultaneously.",
	},
	runOnly: {
		label: "Run-only",
		tip: "Formula: Run-only = unmatched run items = near-misses + unlinked extras. Near-misses were closest to a missing reference item on ≥1 field but failed ≥1 gate; unlinked extras had no close reference counterpart.",
	},
	movedCluster: {
		label: "Moved between clusters",
		tip: "Formula: count of matched entities in the partition universe whose run cluster assignment differs from their reference cluster assignment.",
	},
	ari: {
		label: "Cluster similarity",
		tip: "Algorithm: compare every pair of completed runs with the Adjusted Rand Index (Hubert–Arabie), then average the scores. For each run pair, check which item pairs share a cluster, ignore cluster labels, and correct for chance. 1 = identical partition, 0 = chance-level agreement, below 0 = worse than chance.",
	},
	f1: {
		label: "Cluster-pair F1",
		tip: "Algorithm: for two runs, treat item pairs placed in the same cluster as positive matches. Precision is the share of predicted pairs that also agree in the other run; recall is the share of shared pairs recovered. F1 is their harmonic mean across run pairs.",
	},
	presence: {
		label: "Appears in runs",
		tip: "pass@1 = fraction of runs containing the item (mean presence). Partial presence across repeats indicates instability.",
	},
	passAtM: {
		label: "Stable in every run",
		tip: "Algorithm (pass^M = stable / itemsTotal): align items across completed runs with the probe's matching rules, then divide the number present in every run by all distinct aligned items.",
	},
	passAt1: {
		label: "Mean presence",
		tip: "Algorithm (pass@1): for each aligned item, divide the completed runs containing it by all completed runs, then average those fractions across all items.",
	},
	gap: {
		label: "Presence gap",
		tip: "Algorithm (gap = pass@1 − pass^M): mean presence (pass@1) minus the stable-in-every-run share (pass^M). A larger positive gap means items appear often on average but still miss individual runs.",
	},
	j: {
		label: "Cluster neighborhood",
		tip: "Jaccard similarity of cluster neighborhoods: |shared neighbors| / |union of neighbors|. 1 = identical neighbors, 0 = disjoint.",
	},
	coMembership: {
		label: "Pair co-membership",
		tip: "Fraction of entity pairs placed in the same cluster across runs.",
	},
	degenerate: {
		label: "Degenerate pair",
		tip: "One run placed all items into a single cluster or into all singletons — ARI is undefined for that pair.",
	},
	stem: {
		label: "Composite features",
		tip: "Composite feature gate: every declared sub-feature must pass its threshold (AND-gate across sub-matchers).",
	},
	rep: {
		label: "Repeat N",
		tip: "Repeat index in the stability matrix.",
	},
	checks: {
		label: "Contract checks",
		tip: "Deterministic integrity invariants declared on the probe (such as set cover, uniqueness, cardinality, or foreign-key consistency).",
	},
	attempts: {
		label: "LLM attempts",
		tip: "Total model calls executed across workflow steps; errors and length cut-offs are tracked separately.",
	},
	errorRate: {
		label: "Error rate",
		tip: "Ratio of failed items over evaluated items. When denominator is 0, renders as n/a rather than a fabricated zero.",
	},
	fresh: {
		label: "Fresh",
		tip: "Report recomputed under current rules and runs. Loading the page makes no embedding calls.",
	},
	stale: {
		label: "Stale",
		tip: "Rules or runs changed since computation — recompute to refresh. The saved snapshot is shown and marked stale.",
	},
	notComputed: {
		label: "Not computed",
		tip: "No saved report yet. Recompute is explicit; opening a page never starts embedding work.",
	},
	deltaInOut: {
		label: "Input/output change",
		tip: "How much a step's input or output item count changed relative to the base run.",
	},
	universe: {
		label: "Aligned entities",
		tip: "Entities matched across runs by the probe's identity rule.",
	},
	exactPairs: {
		label: "Identical pairs",
		tip: "Run pairs with identical clustering (ARI = 1).",
	},
	flaky: {
		label: "Items in only some runs",
		tip: "Algorithm: align items across completed runs using the probe's matching rules. Count an item here when it appears in at least one run but misses at least one completed run.",
	},
	blind: {
		label: "Blind spots",
		tip: "Reference items not matched in every run (golden-side gaps), including items matched in zero runs.",
	},
	goldenRepeatability: {
		label: "Reference items in every run",
		tip: "Algorithm (allRunsRate = matchedInAllRuns / referenceTotal): match each reference item 1-to-1 to each completed run under all applicable field gates, then divide reference items matched in every run by total reference items.",
	},
	partition: {
		label: "Cluster partition",
		tip: "Label-free clustering comparison across runs (ARI + pairwise co-membership F1).",
	},
	schema: {
		label: "Snapshot older than schema",
		tip: "Data exists, but the saved report predates per-run field or cluster persistence. Recompute to populate the breakdown.",
	},
	runItems: {
		label: "Stability items",
		tip: "Total stability items produced by the run and evaluated against the reference set (totals.runItems).",
	},
	headline: {
		label: "Headline metric",
		tip: "The probe's primary metric (or first finite numeric metric when no primary metric is marked), shown with its exact label, value, and source. Absence of a numeric metric renders as unavailable, never as zero.",
	},
	cost: {
		label: "Cost",
		tip: "Sum of model-call cost in USD. Lower is better (advisory, not quality).",
	},
	duration: {
		label: "Duration",
		tip: "Wall-clock execution time. Lower is better (advisory).",
	},
	embedding: {
		label: "Embedding match",
		tip: "Cosine similarity between vector embeddings compared against the field's declared threshold.",
	},
	pairwise: {
		label: "Pairwise similarity",
		tip: "Mean applicable-field similarity over best-matching pairs across completed run pairs.",
	},
	match: {
		label: "Match rule",
		tip: "AND-gate across all declared field rules: every applicable field must pass its threshold for two items to match.",
	},
} as const satisfies Record<string, GlossaryEntry>;

export type GlossaryKey = keyof typeof GLOSSARY;

/** Lookup with graceful fallback for unknown keys (never drop the label). */
export function glossaryEntry(key: string): GlossaryEntry & { known: boolean } {
	const entry = (GLOSSARY as Record<string, GlossaryEntry>)[key];
	if (entry) return { ...entry, known: true };
	return { label: key, tip: `Unknown glossary key: ${key}`, known: false };
}
