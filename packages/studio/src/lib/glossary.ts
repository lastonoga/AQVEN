/**
 * GLOSSARY — unified plain-language + ALGORITHM glossary (EN UI).
 * Single source for every metric tooltip (redesign-spec P3 / §2, R14).
 * Transferred as-is from the approved mockup docs/ui-review/mockups/index.html
 * (rev R1–R38, read 24.11.2026). 32 terms.
 */

export type GlossaryEntry = { label: string; tip: string };

export const GLOSSARY = {
	coverage: {
		label: "Found from reference",
		tip: "matched/total vs golden: how many reference items the probe matched. Missing items are listed below.",
	},
	ari: {
		label: "Grouping similarity",
		tip: "Algorithm: compare every pair of completed runs with the Adjusted Rand Index (Hubert–Arabie), then average the scores. For each run pair, check which item pairs share a group, ignore group names, and correct the result for chance. 1 = identical grouping, 0 = chance-level agreement, below 0 = worse than chance. The range shows the lowest and highest run-pair scores.",
	},
	f1: {
		label: "Group-pair F1",
		tip: "Algorithm: for two runs, treat item pairs placed in the same group as positive matches. Precision is the share of predicted pairs that also agree in the other run; recall is the share of shared pairs that the run recovers. F1 is their harmonic mean; the KPI reports the mean across run pairs.",
	},
	presence: {
		label: "Appears in runs",
		tip: "pass@1 = fraction of runs containing the item (mean presence). 1 of 2 = unstable.",
	},
	passAtM: {
		label: "Stable in every run",
		tip: "Algorithm (pass@M): align items across completed runs with the probe's matching rules, then divide the number present in every run by all distinct aligned items. Unlike mean presence, an item that misses even one run is not stable. For example, with 3 runs, an item present in only 2 is excluded from the stable count.",
	},
	passAt1: {
		label: "Mean presence",
		tip: "Algorithm (pass@1): for each aligned item, divide the completed runs containing it by all completed runs, then average those fractions across all items. This describes presence in a typical run; it is not the share of items present in every run.",
	},
	gap: {
		label: "Presence gap",
		tip: "Algorithm: mean presence (pass@1) minus the stable-in-every-run share (pass@M). A larger positive gap means items are often present overall but still miss some runs. The two numbers answer different questions: typical-run presence versus presence in all runs.",
	},
	j: {
		label: "Group neighborhood",
		tip: "Jaccard of group neighborhoods: |shared neighbors| / |union of neighbors|. 1 same neighbors, 0 different.",
	},
	coMembership: {
		label: "Pair co-membership",
		tip: "Fraction of service pairs left in the same group across runs.",
	},
	degenerate: {
		label: "Degenerate pair",
		tip: "One run put everything in a single cluster or all singletons — nothing to compare.",
	},
	stem: {
		label: "Name features",
		tip: "Word stem + numbers exact, AND-gate: every declared feature must pass its threshold (stem → cosine embedding ≥ 0.85; numbers → exact).",
	},
	rep: {
		label: "Repeat N",
		tip: "Repeat index in the stability matrix.",
	},
	checks: {
		label: "Contract checks",
		tip: "Result-integrity rules (ID conservation, non-empty evidence, valid group references): 3 of 3 passed.",
	},
	attempts: {
		label: "LLM attempts",
		tip: "How many model calls were made; errors / cut-offs counted separately.",
	},
	errorRate: {
		label: "Error rate",
		tip: "Fraction of batch items with an extraction error. Non-batch probes have no batch items (total 0) → n/a, not a quality signal.",
	},
	fresh: {
		label: "Fresh",
		tip: "Report recomputed under current rules/runs. Loading the page makes no embedding calls.",
	},
	stale: {
		label: "Stale",
		tip: "Rules or runs changed — recompute. The saved snapshot is shown, honestly marked.",
	},
	notComputed: {
		label: "Not computed",
		tip: "No saved report yet. Recompute is explicit; opening a page never starts embedding work.",
	},
	deltaInOut: {
		label: "Input/output change",
		tip: "How much a step's input/output changed vs the base run.",
	},
	universe: {
		label: "Aligned entities",
		tip: "Entities matched across runs by a stable identity key.",
	},
	exactPairs: {
		label: "Identical pairs",
		tip: "Run pairs with fully identical grouping (ARI = 1).",
	},
	flaky: {
		label: "Items in only some runs",
		tip: "Algorithm: align items across completed runs using the probe's matching rules. Count an item here when it appears in at least one run but misses at least one run — with 3 runs, presence is 1/3 or 2/3. Items never found are reported separately when a reference is bound.",
	},
	blind: {
		label: "Blind spots",
		tip: "Reference items not found in every run (golden-side issues); includes items found in no run at all.",
	},
	goldenRepeatability: {
		label: "Reference items in every run",
		tip: "Algorithm: match each reference item to each completed run with the probe's matching rules, then divide reference items found in every run by all reference items. Per-run coverage is the share of the reference found in one run; the average and min–max summarize those per-run shares. This reference-anchored metric is different from between-run item stability.",
	},
	partition: {
		label: "Group partition",
		tip: "Label-free grouping comparison across runs (ARI + pairwise F1).",
	},
	schema: {
		label: "Snapshot older than schema",
		tip: "Data exists but the report predates per-run group/field persistence. Recompute to fill the breakdown.",
	},
	runItems: {
		label: "Stability items",
		tip: "Total stability items produced by the run and compared against the reference set (totals.runItems).",
	},
	headline: {
		label: "Headline metric",
		tip: "The run's largest finite numeric metric or numeric sub-value. The exact metric label, value and source are shown for each run; no entity kind is inferred. No numeric metric renders as unavailable, never as zero.",
	},
	cost: {
		label: "Cost",
		tip: "Sum of model-call cost. Lower is better (advisory, not quality).",
	},
	duration: {
		label: "Duration",
		tip: "Wall time. Lower is better (advisory).",
	},
	embedding: {
		label: "Embedding match",
		tip: "Cosine similarity (cosineKernel) between name embeddings; default threshold 0.85.",
	},
	pairwise: {
		label: "Pairwise similarity",
		tip: "Mean applicable-field similarity over the best-matching pair (U-statistic across run pairs).",
	},
	match: {
		label: "Match rule",
		tip: "AND across all declared field gates: every field must pass its threshold for a match.",
	},
} as const satisfies Record<string, GlossaryEntry>;

export type GlossaryKey = keyof typeof GLOSSARY;

/** Lookup with graceful fallback for unknown keys (never drop the label). */
export function glossaryEntry(key: string): GlossaryEntry & { known: boolean } {
	const entry = (GLOSSARY as Record<string, GlossaryEntry>)[key];
	if (entry) return { ...entry, known: true };
	return { label: key, tip: `Unknown glossary key: ${key}`, known: false };
}
