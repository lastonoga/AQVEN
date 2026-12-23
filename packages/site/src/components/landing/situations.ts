export type SituationId =
	| "catalogs"
	| "multimodal-archives"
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
		eyebrow: "01 · Multi-Source Catalogs & Reviews",
		indexLabel: "Multi-source catalogs & reviews (60% → 98%)",
		verb: "Catalogs & Reviews",
		title: "Clean and deduplicate records across 100+ messy sources",
		summary:
			"Pull listings, service menus, price pages, and customer reviews across languages, standardize fields step by step with your coding agent, and merge duplicates without losing source quotes.",
		points: [
			"Your coding agent tunes isolated steps from a 60% first draft up to 91% using $0.00 saved-output re-checks.",
			"Visual Studio exposes blind embedding or LLM phrasing matches so the agent can benchmark candidate models and lock in 98% stability.",
			"Overnight catalog updates run for 50–70% less through detached 24-hour provider Batch APIs.",
		],
		doc: {
			label: "See AI agent workflow",
			href: "/features/agent-workflow/",
		},
	},
	{
		id: "multimodal-archives",
		num: "02",
		eyebrow: "02 · Video, Audio, Photos & Scanned PDFs",
		indexLabel: "Multimodal archives: video, audio, photos & PDFs",
		verb: "Multimodal Archives",
		title: "Process any media file your LLM supports without broken batches",
		summary:
			"Classify, transcribe, and extract structured records across video clips, call recordings, property photos, and scanned PDFs even when files are blurry or occasionally blocked by a provider filter.",
		points: [
			"Supports every modality your model accepts, with automatic SHA-256 blob staging for provider Batch APIs.",
			"Heterogeneous backup models rescue individual items automatically if a primary vision or audio model blocks one file.",
			"Preview video, audio, images, and PDFs right beside the model output in localhost Studio while rare borderline files pause for one human click.",
		],
		doc: {
			label: "Tour Local Visual Studio",
			href: "/features/visual-studio/",
		},
	},
	{
		id: "tables-and-invoices",
		num: "03",
		eyebrow: "03 · Invoices, Contracts & Dense Tables",
		indexLabel: "Invoices, contracts, and dense price tables",
		verb: "Invoices & Tables",
		title: "Extract every row without silent drops or invented IDs",
		summary:
			"Turn dense multi-page financial schedules, contracts, and invoices into typed TypeScript records where every line item, currency, and condition must be accounted for.",
		points: [
			"Input-to-output ID conservation guarantees zero rows vanish silently.",
			"10-run consistency tests expose ambiguous table headers where a model flips interpretations.",
			"Self-healing stage checkpoints let you fix a downstream formatting rule without re-running or re-paying for extraction.",
		],
		doc: {
			label: "Explore step testing & stability",
			href: "/features/step-testing/",
		},
	},
	{
		id: "split-mega-prompts",
		num: "04",
		eyebrow: "04 · Refactoring Expensive Mega-Prompts",
		indexLabel: "Splitting slow frontier mega-prompts (-50–70% cost)",
		verb: "Refactoring Mega-Prompts",
		title: "Replace one fragile frontier prompt with fast, low-cost steps",
		summary:
			"Split a 4,000-word prompt that burns frontier-model budget into three small, verifiable TypeScript steps that run faster on right-sized models and batch for half price.",
		points: [
			"Your coding agent isolates one clear job per step and proves each step against a saved reference set.",
			"Compare dollar cost and accuracy across candidate models side by side in Visual Studio.",
			"Combine lighter per-step models with official 24-hour Batch APIs to cut total inference spend by 50–70%.",
		],
		doc: {
			label: "See Batch API cost math",
			href: "/features/batch-processing/",
		},
	},
];
