export type SituationId =
	| "stop-breaks"
	| "test-cheap"
	| "catch-flaky"
	| "start-simple"
	| "ship-same-code";

export type DocLink = { readonly label: string; readonly href: string };

export type Situation = {
	readonly id: SituationId;
	readonly verb: string;
	readonly title: string;
	readonly question: string;
	readonly summary: string;
	readonly doc: DocLink;
};

export const USE_CASES_PATH = "/use-cases/";

export const situationHref = (id: SituationId): string =>
	`${USE_CASES_PATH}#${id}`;

export const SITUATIONS: readonly Situation[] = [
	{
		id: "stop-breaks",
		verb: "Stop silent mistakes",
		title: "Stop the AI from skipping items or making up IDs.",
		question: "Why did it drop 3 records and invent an ID?",
		summary:
			"Catch missing items, invalid IDs, and off-list categories automatically before bad data hits your app.",
		doc: {
			label: "Universal LLM failure modes",
			href: "/core/llm-failure-modes/",
		},
	},
	{
		id: "test-cheap",
		verb: "Test before spending",
		title: "Catch broken wiring for $0 and test on 3 items first.",
		question: "Did my prompt edit break two other cases?",
		summary:
			"Validate your setup offline, run a tiny sample first, and see what changed before running thousands of records.",
		doc: { label: "Quickstart", href: "/start/quickstart/" },
	},
	{
		id: "catch-flaky",
		verb: "Catch flaky answers",
		title: "See which inputs flip answers across repeated runs.",
		question: "Why did the same input give a different answer?",
		summary:
			"Run the same data 10 times in a row to spot unstable edge cases instead of trusting one lucky test.",
		doc: { label: "Stability testing", href: "/evaluate/stability/" },
	},
	{
		id: "start-simple",
		verb: "Start simple",
		title: "Start with one prompt. Add complexity only when tests prove it.",
		question: "Do I really need a complex multi-agent setup?",
		summary:
			"Begin with one clean LLM call. Add batching, review loops, or a second model only when data shows you need them.",
		doc: { label: "Escalating workflow complexity", href: "/workflows/" },
	},
	{
		id: "ship-same-code",
		verb: "Ship without rewriting",
		title: "Connect tested steps straight into production.",
		question: "Why do I have to rewrite my evals for production?",
		summary:
			"Every tested step is already a real TypeScript workflow step on VoltAgent. Connect them and ship with checks still on.",
		doc: {
			label: "Assembling pipelines",
			href: "/workflows/assembling-pipelines/",
		},
	},
];
