import { Compare10 } from "@/components/compare10";
import type { Faq1Item } from "@/components/faq1";
import { Feature43, type Feature43Item } from "@/components/feature43";
import {
	FEATURES_PATH,
	FEATURE_PATHS,
	QUICKSTART,
} from "@/components/landing/site-nav";
import {
	AfterAqvenVisual,
	BatchWaveSavingsVisual,
	BeforeTerminalVisual,
	ProcessMissingDiffVisual,
	ProcessPromptTraceVisual,
	ProcessShipPipelineVisual,
	ProcessSplitGraphVisual,
} from "@/components/landing/visuals";
import { Process2, type Process2Step } from "@/components/process2";
import { Bot, CheckSquare, Coins, Monitor, Workflow } from "lucide-react";

const TRUST_PILLS: readonly string[] = [
	"100% Local SQLite (No Account)",
	"Apache-2.0 Open Source",
	"TypeScript & Zod",
	"Claude Code, Cursor & Codex MCP",
	"Images, PDFs & Tables",
	"Up to 50% Off via Provider Batch APIs",
];

export const TrustStrip = () => (
	<div className="border-y border-border bg-background-subtle">
		<div className="container mx-auto flex flex-wrap items-center justify-center gap-x-4 gap-y-2 px-6 py-3.5 font-mono text-[11px] text-muted-foreground xl:gap-x-5">
			{TRUST_PILLS.map((item) => (
				<span
					key={item}
					className="inline-flex items-center gap-1.5 whitespace-nowrap"
				>
					<span
						className="size-1 rounded-full bg-brand/75"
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
		heading="Stop debugging giant prompts by reading raw JSON."
		description="A demo on three clean files takes an afternoon. Getting that same AI task ready for thousands of customer records usually turns into weeks of blind trial and error."
		legacyTitle="Typical prompt-and-pray loop"
		signalTitle="Step-by-step with AQVEN"
		legacyVisual={<BeforeTerminalVisual />}
		signalVisual={<AfterAqvenVisual />}
		legacyFeatures={[
			{
				text: "One big prompt drops rows or makes up IDs when inputs get long.",
			},
			{
				text: "Editing a rule to fix one edge case breaks three cases that worked an hour ago.",
			},
			{
				text: "Prompts are tested in throwaway scripts, then rewritten from scratch for production.",
			},
		]}
		signalFeatures={[
			{
				text: "Every small step enforces input ID matching and full row coverage automatically.",
			},
			{
				text: "Add a new quality rule and re-score yesterday's saved answers for $0.00.",
			},
			{
				text: "Proven TypeScript steps connect straight into your production workflow.",
			},
		]}
	/>
);

const HOME_PROCESS_STEPS: readonly Process2Step[] = [
	{
		step: "01",
		title: "Split the job into small steps with your coding agent",
		description:
			"Describe the business task to Claude Code, Cursor, or Codex. Together you define clear TypeScript data contracts and break the work into small, single-purpose AI steps instead of one fragile prompt.",
		link: {
			text: "See how coding agents work with AQVEN",
			url: FEATURE_PATHS.agentWorkflow,
		},
		visual: <ProcessSplitGraphVisual />,
	},
	{
		step: "02",
		title: "Refine one step on a few real examples",
		description:
			"Run a 3-item test, open the visual diff in your browser, and tighten the checks until the metrics meet your bar. Re-running newly added checks on saved model answers costs $0.00 because no new API calls are made.",
		link: {
			text: "Explore small-step testing",
			url: FEATURE_PATHS.stepTesting,
		},
		visual: <ProcessMissingDiffVisual />,
	},
	{
		step: "03",
		title: "Grow a reusable library of proven steps",
		description:
			"Move down your task one step at a time: extract rows, clean names, match photos, verify totals. Each finished step stays in git with its own test examples and pass criteria, ready to reuse across projects.",
		link: {
			text: "Tour the local browser UI",
			url: FEATURE_PATHS.visualStudio,
		},
		visual: <ProcessPromptTraceVisual />,
	},
	{
		step: "04",
		title: "Connect your steps into the finished workflow",
		description:
			"Chain those exact TypeScript steps into one end-to-end process. Clear items run straight through, rare borderline items pause for a quick human decision, and any failed step restarts from its saved checkpoint without re-paying for earlier steps.",
		link: {
			text: "See production workflow assembly",
			url: FEATURE_PATHS.productionWorkflows,
		},
		visual: <ProcessShipPipelineVisual />,
	},
	{
		step: "05",
		title: "Run high-volume jobs for up to 50% less",
		description:
			"Verify the connected workflow on a small sample. When you have thousands of records to process, run the exact same workflow through official provider Batch APIs (OpenAI, Anthropic, Gemini, or OpenRouter) at up to half the standard token price.",
		link: {
			text: "See how batch savings work",
			url: FEATURE_PATHS.batchProcessing,
		},
		visual: <BatchWaveSavingsVisual />,
	},
];

export const HomeProcess = () => (
	<Process2
		id="workflow"
		heading="From rough idea to low-cost production in five steps."
		description="You set the rules and approve the numbers. Your coding agent handles the repetitive test runs in between."
		ctaText="Follow the 2-minute Quickstart"
		ctaUrl={QUICKSTART}
		steps={HOME_PROCESS_STEPS}
	/>
);

const HOME_CAPABILITY_ITEMS: readonly Feature43Item[] = [
	{
		eyebrow: "Agent Teamwork",
		heading: "Let your coding agent run the test loop.",
		description:
			"Pre-wired MCP tools and agent skills let Claude Code, Cursor, and Codex test one change at a time without stuffing raw logs into context or hardcoding test words.",
		link: {
			text: "Read agent workflow",
			url: FEATURE_PATHS.agentWorkflow,
		},
		icon: <Bot className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Step Testing",
		heading: "Catch bad outputs on 3 items, not 10,000.",
		description:
			"Block made-up IDs and skipped rows, re-score saved outputs for $0.00, and repeat the same input 10 times to expose answers that flip randomly.",
		link: {
			text: "Read step testing",
			url: FEATURE_PATHS.stepTesting,
		},
		icon: <CheckSquare className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Local Browser UI",
		heading: "Spot mistakes in seconds without reading JSON.",
		description:
			"Inspect exact prompts, field-by-field diffs, rendered PDFs and photos, and cent-level step costs in a fast local web UI on your own machine.",
		link: {
			text: "Tour the visual UI",
			url: FEATURE_PATHS.visualStudio,
		},
		icon: <Monitor className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Production Workflows",
		heading: "Ship the exact steps you tested.",
		description:
			"Connect proven steps into multi-stage workflows with built-in human review queues for edge cases and checkpoint restarts when a downstream step fails.",
		link: {
			text: "Read workflow assembly",
			url: FEATURE_PATHS.productionWorkflows,
		},
		icon: <Workflow className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "50%-Off Batch Mode",
		heading: "Cut large API bills in half.",
		description:
			"Dispatch big backfills to official provider Batch APIs for up to 50% less, with automatic cost comparison beforehand and bad-file isolation so one rejected item never ruins a batch.",
		link: {
			text: "Read batch processing",
			url: FEATURE_PATHS.batchProcessing,
		},
		icon: <Coins className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const HomeCapabilities = () => (
	<Feature43
		id="capabilities"
		title="Every piece you need, built into one TypeScript repo."
		description="Open any capability below to see how it works and what it saves you."
		features={HOME_CAPABILITY_ITEMS}
		buttonText="View all features"
		buttonUrl={FEATURES_PATH}
	/>
);

export type FaqItem = Faq1Item;

export const FAQS: readonly FaqItem[] = [
	{
		question: "Do I need to create a cloud account or upload client data?",
		answer:
			"Everything runs locally on your machine. Your prompts, files, costs, and run history stay inside a local .aqven SQLite folder in your project, using your own model API keys.",
	},
	{
		question:
			"Will I have to rewrite my tested steps when moving to production?",
		answer:
			"You run the exact same TypeScript modules in production. Tested steps plug directly into multi-stage workflows and inherit their data checks, human review pauses, checkpoint restarts, and batch mode automatically.",
	},
	{
		question: 'Where does the "up to 50% lower API cost" come from?',
		answer:
			"OpenAI Batch API, Anthropic Message Batches, Google Gemini Batch API, and OpenRouter all publish an official 50% token discount for asynchronous batch workloads completed within a 24-hour window. AQVEN packages, submits, polls, and resumes your multi-step workflow across those official endpoints automatically, and estimates your live cost first so you only use batch mode when the dollar savings are worth the wait.",
	},
	{
		question: "Does it handle PDFs, photos, and custom comparison rules?",
		answer:
			"Yes. Steps accept text, JSON, images, and PDFs, support automatic backup models when a provider blocks a file, and let you plug in custom TypeScript comparison functions (such as image similarity or numeric tolerance).",
	},
];
