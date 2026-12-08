export type SituationId =
	| "catalogs"
	| "photos-and-pdfs"
	| "tables-and-invoices"
	| "split-mega-prompts";

export type DocLink = { readonly label: string; readonly href: string };

export type Situation = {
	readonly id: SituationId;
	readonly num: string;
	readonly eyebrow: string;
	readonly indexLabel: string;
	readonly verb: string;
	readonly title: string;
	readonly summary: string;
	readonly points: readonly string[];
	readonly doc: DocLink;
};

export const USE_CASES_PATH = "/use-cases/";

export const situationHref = (id: SituationId): string =>
	`${USE_CASES_PATH}#${id}`;

export const SITUATIONS: readonly Situation[] = [
	{
		id: "catalogs",
		num: "01",
		eyebrow: "01 · Catalogs & Marketplaces",
		indexLabel: "Multi-source catalog cleaning",
		verb: "Catalogs & Marketplaces",
		title: "Clean and deduplicate messy records across sources",
		summary:
			"Pull product listings, service menus, price lists, and customer reviews from different formats, standardize fields step by step, and merge duplicate entries without losing source evidence.",
		points: [
			"Step 1 extracts raw items with strict source-quote checks; Step 2 merges duplicates using embeddings and focused LLM tie-breakers.",
			"Re-run newly added price or unit checks on saved runs for $0.00 while tuning.",
			"Process full catalog updates overnight for up to 50% less with --batch-detach.",
		],
		doc: {
			label: "Cut Batch API Costs in Half",
			href: "/features/batch-processing/",
		},
	},
	{
		id: "photos-and-pdfs",
		num: "02",
		eyebrow: "02 · Photos & Document Archives",
		indexLabel: "Photo and PDF archive classification",
		verb: "Photos & Document Archives",
		title: "Classify thousands of images and PDFs reliably",
		summary:
			"Match property photos, receipts, or scanned PDFs to structured categories even when files are blurry, rotated, or occasionally blocked by a provider's safety filter.",
		points: [
			"Automatic model fallback switches to a backup vision model when a primary provider blocks or fails on one image.",
			"Low-confidence or unreadable files pause in the human review queue while clear files finish.",
			"Preview the actual photo or PDF right beside the model's answer in your local browser UI.",
		],
		doc: {
			label: "Inspect Visually in Your Browser",
			href: "/features/visual-studio/",
		},
	},
	{
		id: "tables-and-invoices",
		num: "03",
		eyebrow: "03 · Invoices, Contracts & Price Tables",
		indexLabel: "Invoices, contracts, and price tables",
		verb: "Invoices, Contracts & Price Tables",
		title: "Extract every row without silent drops",
		summary:
			"Turn dense multi-page tables and schedules into typed TypeScript records where every line item, currency, and condition must be accounted for.",
		points: [
			"Input-to-output completeness checks guarantee no row disappears silently.",
			"10-run consistency tests catch ambiguous table headers where the model flips interpretations.",
			"Failed downstream formatting steps restart from saved checkpoints without re-running OCR or extraction.",
		],
		doc: {
			label: "Test Small Steps First",
			href: "/features/step-testing/",
		},
	},
	{
		id: "split-mega-prompts",
		num: "04",
		eyebrow: "04 · Refactoring Legacy Prompts",
		indexLabel: "Splitting a slow mega-prompt",
		verb: "Refactoring Legacy Prompts",
		title: "Break up a slow, fragile mega-prompt",
		summary:
			"Replace a 4,000-word prompt that requires an expensive frontier model with three small, testable steps that run faster and cheaper on lighter models.",
		points: [
			"Your coding agent isolates one responsibility per step and proves quality against a saved reference set.",
			"Compare cost and accuracy across candidate models side by side in local Studio.",
			"Ship the connected steps as one clean TypeScript module.",
		],
		doc: {
			label: "Work With Your Coding Agent",
			href: "/features/agent-workflow/",
		},
	},
];
