import { Feature43, type Feature43Item } from "@/components/feature43";
import { StudioScreenshot } from "@/components/landing/screenshot-placeholder";
import { QUICKSTART, REPO } from "@/components/landing/site-nav";
import {
	CaseSmokeGateVisual,
	EscalationLadderVisual,
	ProcessMissingDiffVisual,
} from "@/components/landing/visuals";
import { Timeline3, type Timeline3Item } from "@/components/timeline3";
import { ArrowRight, Bot, ShieldCheck, SlidersHorizontal } from "lucide-react";

const CASES_INDEX = [
	{ id: "stop-mistakes", num: "01", title: "Stop silent mistakes" },
	{ id: "test-cheaply", num: "02", title: "Test before spending" },
	{ id: "catch-flaky", num: "03", title: "Catch flaky answers" },
	{ id: "start-simple", num: "04", title: "Start simple" },
	{ id: "ship-same-code", num: "05", title: "Ship without rewriting" },
] as const;

const CasesHeroList = () => (
	<div className="w-full overflow-hidden rounded-xl border border-border bg-card">
		<ol className="divide-y divide-border">
			{CASES_INDEX.map((item) => (
				<li key={item.id}>
					<a
						href={`#${item.id}`}
						className="flex items-center justify-between gap-4 px-5 py-3.5 text-sm transition-colors hover:bg-muted/60"
					>
						<span className="flex items-center gap-3">
							<span className="font-mono text-xs text-brand">{item.num}</span>
							<span className="font-medium text-foreground">{item.title}</span>
						</span>
						<ArrowRight
							className="size-3.5 shrink-0 text-muted-foreground"
							aria-hidden="true"
						/>
					</a>
				</li>
			))}
		</ol>
	</div>
);

export const useCasesIndexVisual = <CasesHeroList />;

const AGENT_LOOP_FEATURES: readonly Feature43Item[] = [
	{
		eyebrow: "You",
		heading: "Own the rules.",
		description:
			"Define what a right answer looks like, inspect edge cases in Studio, and approve before scaling.",
		icon: (
			<SlidersHorizontal
				className="size-5 text-foreground"
				aria-hidden="true"
			/>
		),
	},
	{
		eyebrow: "Coding Agent",
		heading: "Run the fast loop.",
		description:
			"Claude Code or Codex edits one rule, runs $0 checks, tests small samples, and reads traces via MCP.",
		icon: <Bot className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "AQVEN",
		heading: "Enforce and measure.",
		description:
			"Runs on VoltAgent, blocks bad outputs, tracks exact cost, and spots flaky items across runs.",
		icon: (
			<ShieldCheck className="size-5 text-emerald-400" aria-hidden="true" />
		),
	},
];

export const WhoDoesWhat = () => (
	<Feature43
		id="overview"
		className="bg-background-subtle"
		title="Your coding agent tests. You decide."
		description="AQVEN splits the work cleanly between you, your coding agent, and a deterministic runtime."
		features={AGENT_LOOP_FEATURES}
	/>
);

const CASE_ITEMS: readonly Timeline3Item[] = [
	{
		id: "stop-mistakes",
		eyebrow: "01 · Stop silent mistakes",
		title: "Stop the AI from skipping items or making up IDs.",
		description:
			"Bind output IDs to each request's live input so bad data is caught before it reaches downstream code.",
		points: [
			"Zero invented IDs: every output ID is checked against live input.",
			"Zero silent drops: every input record must appear exactly once.",
			"Bounded auto-repair fixes schema glitches before failing.",
		],
		link: {
			text: "Universal LLM failure modes",
			url: "/core/llm-failure-modes/",
		},
		media: <ProcessMissingDiffVisual />,
	},
	{
		id: "test-cheaply",
		eyebrow: "02 · Test before spending",
		title: "Catch broken wiring for $0 and test on 3 items first.",
		description:
			"Validate prompts, schemas, and graph wiring offline, then smoke-test a tiny slice before running full datasets.",
		points: [
			"Offline static validation catches missing prompt variables for $0.",
			"Local mock self-tests verify workflow logic without touching a provider.",
			"Test 3 to 10 real items first before unlocking thousands of records.",
		],
		link: { text: "Quickstart", url: "/start/quickstart/" },
		media: <CaseSmokeGateVisual />,
	},
	{
		id: "catch-flaky",
		eyebrow: "03 · Catch flaky answers",
		title: "See which inputs flip answers across repeated runs.",
		description:
			"A single passing run hides randomness. Repeat the exact same input 10 times and isolate only the flipping records.",
		points: [
			"Separate provider and network errors from real model inconsistency.",
			"Spot per-item flip rates across every field and cluster.",
			"Open the exact flipping prompt and raw reply in Studio.",
		],
		link: { text: "Stability testing", url: "/evaluate/stability/" },
		media: (
			<StudioScreenshot
				name="crop-ari-heatmap"
				alt="Zoomed AQVEN Studio 10x10 Pairwise ARI heatmap showing 1.00 identical runs vs 0.90 Rep 7 divergence"
			/>
		),
	},
	{
		id: "start-simple",
		eyebrow: "04 · Start simple",
		title: "Start with one prompt. Escalate only on evidence.",
		description:
			"Most tasks finish at Level 1 with one clean structured LLM call. Add complexity only when tests prove a ceiling.",
		points: [
			"Level 1: single structured LLM call covers ~80% of tasks.",
			"Level 2–3: add parallel batching or semantic/image merge only when needed.",
			"Level 4: add a critic loop or second model only for proven hard edge cases.",
		],
		link: { text: "Escalation guide", url: "/workflows/" },
		media: <EscalationLadderVisual />,
	},
	{
		id: "ship-same-code",
		eyebrow: "05 · Ship without rewriting",
		title: "Connect tested steps straight into production.",
		description:
			"Every tested step is already a pure TypeScript VoltAgent workflow. Snap proven steps together with zero glue.",
		points: [
			"Reuse the exact TypeScript step you tested locally — no eval-to-prod rewrite.",
			"Keep shared rate limits, checkpoints, and step resume active in production.",
			"Inspect full traces, token costs, and repair turns on every run.",
		],
		link: {
			text: "Assembling pipelines",
			url: "/workflows/assembling-pipelines/",
		},
		media: (
			<StudioScreenshot
				name="crop-attempt-trace"
				alt="Zoomed AQVEN Studio Attempt #1 inspector showing rendered prompt with enums and allowed IDs plus cost and token telemetry"
			/>
		),
	},
];

export const SituationSections = () => (
	<Timeline3
		heading="Five problems, solved step by step."
		description="Every card below maps directly to a real Studio screen and a reusable TypeScript building block."
		buttons={{
			primary: { text: "Get started", url: QUICKSTART },
			secondary: { text: "GitHub", url: REPO },
		}}
		items={CASE_ITEMS}
	/>
);
