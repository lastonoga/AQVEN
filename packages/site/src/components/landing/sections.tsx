import {
	CaseStudies2,
	type CaseStudies2Act,
	type CaseStudies2Pill,
} from "@/components/case-studies2";
import { Compare10 } from "@/components/compare10";
import type { Faq3Item } from "@/components/faq3";
import { Feature15, type Feature15Item } from "@/components/feature15";
import { FEATURE_PATHS, QUICKSTART } from "@/components/landing/site-nav";
import {
	CaseAct1AgentVisual,
	CaseAct2StudioVisual,
	CaseAct3ModelVisual,
} from "@/components/landing/visuals";
import { Process1, type Process1Step } from "@/components/process1";
import { Bot, CheckSquare, Coins, HeartPulse, Monitor } from "lucide-react";

const TRUST_PILLS: readonly string[] = [
	"Works with any AI coding agent",
	"Every modality your model supports",
	"Self-healing local orchestrator",
	"50–70% lower inference spend",
	"100% local SQLite (no cloud account)",
];

export const TrustStrip = () => (
	<div className="border-y border-border bg-background-subtle">
		<div className="container mx-auto flex flex-wrap items-center justify-center gap-x-5 gap-y-2 px-6 py-3.5 font-mono text-[11px] text-muted-foreground xl:gap-x-6">
			{TRUST_PILLS.map((item) => (
				<span
					key={item}
					className="inline-flex items-center gap-1.5 whitespace-nowrap"
				>
					<span
						className="size-1 rounded-full bg-brand/80"
						aria-hidden="true"
					/>
					{item}
				</span>
			))}
		</div>
	</div>
);

export const HomeCompare = () => (
	<Compare10
		heading="80% accuracy still means checking 100% of the output by hand."
		description="Demos pass on three clean files, then stall on messy real inputs because manual prompt edits break working cases and unguided agents guess blind."
		legacyTitle="Ad-hoc scripts & unguided agents"
		signalTitle="Agent Harness + Visual Studio"
		legacyFeatures={[
			{
				text: "Fixing one edge case breaks three records that worked an hour ago.",
			},
			{
				text: "Coding agents drown in raw logs or hardcode test words to fake a high score.",
			},
			{
				text: "Mid-run crashes restart thousands of items from zero at full live API rates.",
			},
		]}
		signalFeatures={[
			{
				text: "Your coding agent tunes isolated steps against metrics that block test-cheating.",
			},
			{
				text: "Visual Studio exposes bad assumptions and flipping answers in 30 seconds.",
			},
			{
				text: "Crashed workers self-heal from saved checkpoints while Batch APIs cut spend 50–70%.",
			},
		]}
	/>
);

const CASE_STUDY_PILLS: readonly CaseStudies2Pill[] = [
	{ label: "60% → 98% stability", highlight: true },
	{ label: "85% agent-automated" },
	{ label: "5s · $0.008 fix" },
];

const CASE_STUDY_ACTS: readonly CaseStudies2Act[] = [
	{
		step: "Step 01 · Agent Loop",
		badge: "60% → 91%",
		badgeTone: "neutral",
		title: "Your coding agent runs the tuning grind",
		description:
			"Given raw business websites, the AI coding agent split one fragile prompt into typed steps and tested one change per run using $0.00 saved re-checks. Four prompt edits in a row then stalled at 91%.",
		visual: <CaseAct1AgentVisual />,
	},
	{
		step: "Step 02 · Studio UI",
		badge: "Stalled at 91%",
		badgeTone: "warning",
		title: "One 30-second look exposes a blind model",
		description:
			'Opening Visual Studio showed prompt wording was fine. The active model scored shared words like "rental" (83%) higher than real synonyms like "mineral spring" and "drinking water" (76%).',
		visual: <CaseAct2StudioVisual />,
	},
	{
		step: "Step 03 · 5-Second Fix",
		badge: "91% → 98% ✓",
		badgeTone: "success",
		title: "One hint unlocks 98% across repeated runs",
		description:
			"Asked to test alternative models on those failing pairs, the agent benchmarked 7 models in 5 seconds for $0.008, swapped in the winner, and proved 98% across 10 repeated runs.",
		visual: <CaseAct3ModelVisual />,
	},
];

export const HomeCaseStudy = () => (
	<CaseStudies2
		id="case-study"
		className="bg-background-subtle"
		eyebrow="Real Production Case Study"
		heading="How an AI agent and 30 seconds in Studio took a real workflow from 60% to 98%."
		description="Left alone, coding agents plateau around 85–90% rewriting prompts in circles. Seeing one real failure in Studio pointed the agent to the actual fix in seconds."
		workloadLabel="Task"
		workloadText="Deduplicate messy service catalogs across 100+ client websites"
		pills={CASE_STUDY_PILLS}
		acts={CASE_STUDY_ACTS}
	/>
);

const HOME_CAPABILITY_ITEMS: readonly Feature15Item[] = [
	{
		title: "Delegate 85% of step tuning to any coding agent.",
		description:
			"Connect OpenCode, Claude Code, Cursor, Codex, or any CLI and MCP agent to compact failure diffs and anti-cheat metrics that block hardcoded test answers.",
		badge: "01 · AI Agent Workflow",
		href: FEATURE_PATHS.agentWorkflow,
		linkText: "Explore agent workflow",
		icon: <Bot className="size-5" aria-hidden="true" />,
	},
	{
		title: "Catch dropped rows and flipping answers on 3 items.",
		description:
			"Enforce 100% input-to-output ID conservation, re-score saved outputs on disk for $0.00 when you add a rule, and pinpoint flipping records across 10 repeated runs.",
		badge: "02 · Step Testing",
		href: FEATURE_PATHS.stepTesting,
		linkText: "Explore step testing",
		icon: <CheckSquare className="size-5" aria-hidden="true" />,
	},
	{
		title: "Verify visually in 30s and review only 2% edge cases.",
		description:
			"Preview text, PDFs, images, audio, and video beside model answers on localhost, check Batch ROI upfront, resolve paused items, and export ZIPs.",
		badge: "03 · Visual Studio",
		href: FEATURE_PATHS.visualStudio,
		linkText: "Tour Visual Studio",
		icon: <Monitor className="size-5" aria-hidden="true" />,
	},
	{
		title: "Recover crashed runs on a self-healing orchestrator.",
		description:
			"Isolated local workers survive process crashes, 429 rate limits, and laptop sleep by resuming in under 50ms from the last saved SQLite stage checkpoint.",
		badge: "04 · Self-Healing",
		href: FEATURE_PATHS.productionWorkflows,
		linkText: "See self-healing runtime",
		icon: <HeartPulse className="size-5" aria-hidden="true" />,
	},
	{
		title: "Cut inference bills by 50–70% via Batch APIs.",
		description:
			"Route high-volume waves through official 24-hour provider Batch APIs for 50% off, combine lighter per-step models, and fail over across backup providers.",
		badge: "05 · Automatic Batch API",
		href: FEATURE_PATHS.batchProcessing,
		linkText: "See Batch API savings",
		icon: <Coins className="size-5" aria-hidden="true" />,
	},
];

export const HomeCapabilities = () => (
	<Feature15
		id="capabilities"
		heading="Five connected engines built for your AI agent and you."
		description="Handle every modality your model supports, including text, documents, images, audio, video, and structured JSON, inside one local TypeScript repository."
		features={HOME_CAPABILITY_ITEMS}
	/>
);

const HOME_PROCESS_STEPS: readonly Process1Step[] = [
	{
		step: "01",
		title: "Point your coding agent at real inputs",
		description:
			"Drop raw text, documents, images, audio, or video into your repo so your coding agent slices the job into small typed steps.",
	},
	{
		step: "02",
		title: "Prove stability with $0.00 saved re-checks",
		description:
			"Your agent tests one variable per run, enforces full ID coverage, and checks 10-run consistency on 3 sample items.",
	},
	{
		step: "03",
		title: "Verify visual diffs and Batch ROI in Studio",
		description:
			"Spend 30 seconds on localhost inspecting side-by-side diffs and comparing Live versus Batch API dollar cost before scaling.",
	},
	{
		step: "04",
		title: "Run on a self-healing local orchestrator",
		description:
			"Isolated workers recover crashes in under 50ms from saved SQLite stage checkpoints and pause only the rare 2% edge cases.",
	},
	{
		step: "05",
		title: "Scale 50–70% cheaper via provider Batch APIs",
		description:
			"Dispatch detached 24-hour batch waves with backup provider failover, then export verified JSON and media ZIPs.",
	},
];

export const HomeProcess = () => (
	<Process1
		className="border-t border-border"
		heading="Your agent runs the loop. You approve the gates."
		description="Move from three local test samples to a 10,000-item batch campaign inside the exact same TypeScript files."
		ctaText="Follow the 2-minute Quickstart"
		ctaHref={QUICKSTART}
		steps={HOME_PROCESS_STEPS}
	/>
);

export type FaqItem = Faq3Item;

export const FAQS: readonly FaqItem[] = [
	{
		id: "faq-cost",
		question: "Where does the 50–70% lower inference cost come from?",
		answer:
			"Official 24-hour Batch APIs from OpenAI, Anthropic, Google Gemini, and OpenRouter cut standard token pricing by 50% automatically. Splitting one expensive mega-prompt onto right-sized per-step models, packing short records together, and reusing saved stage checkpoints for $0.00 on retries brings total workflow savings to 50–70%.",
	},
	{
		id: "faq-modalities",
		question: "Which data formats and modalities are supported?",
		answer:
			"Every modality your chosen LLM accepts: text, PDFs, images, audio, video, and structured JSON. AQVEN includes automatic SHA-256 media staging for Batch APIs and backup model failover when an upstream provider blocks or rejects a file.",
	},
	{
		id: "faq-agents",
		question: "Which AI coding agents work with AQVEN?",
		answer:
			"Any coding agent that uses CLI commands, MCP servers, or Markdown skills, including OpenCode, Claude Code, Cursor, Codex, and custom terminal agents. Running npx @aqven/create@latest pre-wires the MCP configuration and all six workflow engineering skills.",
	},
	{
		id: "faq-orchestrator",
		question:
			"What happens if a worker crashes, hits rate limits, or my laptop sleeps mid-run?",
		answer:
			"The local orchestrator runs steps in isolated worker processes, coordinates rate limits through a central broker, survives laptop sleep jumps, and restarts any crashed stage from its last saved SQLite checkpoint without paying twice for completed upstream stages.",
	},
	{
		id: "faq-privacy",
		question:
			"Do I need a cloud account or have to upload sensitive client data?",
		answer:
			"No AQVEN cloud account exists. Your prompts, media files, token costs, and checkpoints stay inside a local .aqven SQLite folder on your own machine or server, using your own provider API keys.",
	},
];
