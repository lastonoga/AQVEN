import { Compare10 } from "@/components/compare10";
import { Feature43, type Feature43Item } from "@/components/feature43";
import { Hero1 } from "@/components/hero1";
import type { BreadcrumbItem } from "@/components/landing/breadcrumb";
import type { CodeTab } from "@/components/landing/code-showcase";
import { COMPARE_PATH } from "@/components/landing/compare-path";
import { StudioScreenshot } from "@/components/landing/screenshot-placeholder";
import {
	FEATURES_PATH,
	FEATURE_PATHS,
	QUICKSTART,
} from "@/components/landing/site-nav";
import { USE_CASES_PATH } from "@/components/landing/situations";
import {
	AfterAqvenVisual,
	BatchWaveSavingsVisual,
	BeforeTerminalVisual,
	CaseSmokeGateVisual,
	ProcessMissingDiffVisual,
	ProcessShipPipelineVisual,
} from "@/components/landing/visuals";
import { Process1, type Process1Step } from "@/components/process1";
import { Timeline3, type Timeline3Item } from "@/components/timeline3";
import {
	ArrowRight,
	ArrowUpRight,
	Calculator,
	Code2,
	Coins,
	FileCheck2,
	HardDrive,
	Layers,
	ListChecks,
	Repeat,
	RotateCcw,
	ShieldAlert,
	ShieldCheck,
	Terminal,
	UserCheck,
	Wallet,
	Workflow,
} from "lucide-react";

/* -------------------------------------------------------------------------- */
/*  Shared Feature Directory & Breadcrumbs                                    */
/* -------------------------------------------------------------------------- */

export interface FeatureDirectoryEntry {
	readonly id: string;
	readonly num: string;
	readonly title: string;
	readonly summary: string;
	readonly url: string;
}

export const FEATURE_DIRECTORY: readonly FeatureDirectoryEntry[] = [
	{
		id: "agent-workflow",
		num: "01",
		title: "Work With Your Coding Agent",
		summary: "Claude Code, Cursor, and Codex test one small step at a time",
		url: FEATURE_PATHS.agentWorkflow,
	},
	{
		id: "step-testing",
		num: "02",
		title: "Test Small Steps First",
		summary: "Catch dropped rows and re-score saved outputs for $0.00",
		url: FEATURE_PATHS.stepTesting,
	},
	{
		id: "visual-studio",
		num: "03",
		title: "Inspect Visually in Your Browser",
		summary: "Review prompts, diffs, photos, PDFs, and costs on localhost",
		url: FEATURE_PATHS.visualStudio,
	},
	{
		id: "production-workflows",
		num: "04",
		title: "Connect Steps Into Production",
		summary: "Chain tested steps with human review and checkpoint restarts",
		url: FEATURE_PATHS.productionWorkflows,
	},
	{
		id: "batch-processing",
		num: "05",
		title: "Cut Batch API Costs in Half",
		summary: "Run large volumes for up to 50% less via provider Batch APIs",
		url: FEATURE_PATHS.batchProcessing,
	},
];

export const FEATURES_HUB_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features" },
];

export const AGENT_WORKFLOW_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Work With Your Coding Agent" },
];

export const STEP_TESTING_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Test Small Steps First" },
];

export const VISUAL_STUDIO_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Inspect Visually in Your Browser" },
];

export const PRODUCTION_WORKFLOWS_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Connect Steps Into Production" },
];

export const BATCH_PROCESSING_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Cut Batch API Costs in Half" },
];

/* -------------------------------------------------------------------------- */
/*  Section 3: Features Overview Hub (/features/)                             */
/* -------------------------------------------------------------------------- */

const FeaturesHubJumpCard = () => (
	<div className="w-full overflow-hidden rounded-xl border border-border bg-card shadow-sm">
		<div className="flex items-center justify-between border-b border-border bg-muted/40 px-5 py-3 font-mono text-xs text-muted-foreground">
			<span>5-Step Engineering Workflow</span>
			<span>Jump to capability</span>
		</div>
		<ol className="divide-y divide-border">
			{FEATURE_DIRECTORY.map((item) => (
				<li key={item.id}>
					<a
						href={`#${item.id}`}
						className="group flex items-center justify-between gap-4 px-5 py-3.5 text-sm transition-colors hover:bg-muted/60"
					>
						<span className="flex items-start gap-3.5">
							<span className="mt-0.5 font-mono text-xs font-medium text-brand">
								{item.num}
							</span>
							<span className="space-y-0.5 text-left">
								<span className="block font-medium text-foreground transition-colors group-hover:text-brand">
									{item.title}
								</span>
								<span className="block text-xs text-muted-foreground">
									{item.summary}
								</span>
							</span>
						</span>
						<ArrowRight
							className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-brand"
							aria-hidden="true"
						/>
					</a>
				</li>
			))}
		</ol>
	</div>
);

export const FeaturesHubHero = () => (
	<Hero1
		badge={{ text: "Features Overview" }}
		heading="Build reliable AI automation one verified step at a time."
		description="Each capability in AQVEN solves one practical bottleneck between a working prototype and a low-cost production workflow."
		command="npx @aqven/create@latest my-project"
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Use Cases", url: USE_CASES_PATH },
		}}
		visual={<FeaturesHubJumpCard />}
	/>
);

const FEATURES_HUB_TIMELINE_ITEMS: readonly Timeline3Item[] = [
	{
		id: "agent-workflow",
		eyebrow: "01 · Coding Agents",
		title: "Work With Your Coding Agent",
		description:
			"Every scaffolded project includes an MCP server and six engineering skills for Claude Code, Cursor, Codex, and OpenCode. Your agent splits tasks into small steps, tests one change at a time, and pauses before spending real API budget.",
		points: [
			"Structured MCP summary and diff tools replace 50 MB raw JSON log dumps.",
			"Built-in project rules prevent hardcoding domain words to fake a passing score.",
			"Runs $0.00 offline checks and 3-item tests first, then asks before full runs.",
		],
		link: {
			text: "Explore coding-agent workflow",
			url: FEATURE_PATHS.agentWorkflow,
		},
		media: <CaseSmokeGateVisual />,
	},
	{
		id: "step-testing",
		eyebrow: "02 · Small-Step Testing",
		title: "Test Small Steps First",
		description:
			"Prove each single-purpose AI step on 3 real examples while a test run costs fractions of a cent. When you spot a new edge case, add a check and score yesterday's saved answers on disk for $0.00.",
		points: [
			"Automatic input-to-output ID matching blocks dropped rows and made-up IDs.",
			"Re-check saved model replies against newly added rules with zero API calls.",
			"Repeat the exact same input 10 times to expose borderline records that flip answers.",
		],
		link: {
			text: "Explore small-step testing",
			url: FEATURE_PATHS.stepTesting,
		},
		media: <ProcessMissingDiffVisual />,
	},
	{
		id: "visual-studio",
		eyebrow: "03 · Local Browser UI",
		title: "Inspect Visually in Your Browser",
		description:
			"Open localhost to inspect rendered prompts, field-by-field diffs, inline photos and PDFs, and cent-level token costs. Every run stays in a local SQLite folder inside your repository with zero cloud signup.",
		points: [
			"Compare two prompt or model versions side by side to see what improved or regressed.",
			"Preview images, scanned PDFs, and structured tables right beside model outputs.",
			"Open any failed step, inspect the raw model reply, and restart from that checkpoint.",
		],
		link: {
			text: "Tour the local browser UI",
			url: FEATURE_PATHS.visualStudio,
		},
		media: (
			<StudioScreenshot
				name="crop-hero-run"
				alt="AQVEN local browser UI showing matched items, passed checks, and exact token cost for a test run"
			/>
		),
	},
	{
		id: "production-workflows",
		eyebrow: "04 · Production Assembly",
		title: "Connect Steps Into Production",
		description:
			"Chain your tested TypeScript steps directly into a multi-stage production workflow without rewriting a line. Clear items finish automatically while rare borderline cases pause cleanly for a human decision.",
		points: [
			"Every step carries its data checks, metrics, and model fallback chain into production.",
			"Ambiguous items wait in a browser review queue without holding up passing items.",
			"Failed downstream stages restart from saved checkpoints without re-paying earlier stages.",
		],
		link: {
			text: "See production workflow assembly",
			url: FEATURE_PATHS.productionWorkflows,
		},
		media: <ProcessShipPipelineVisual />,
	},
	{
		id: "batch-processing",
		eyebrow: "05 · Asynchronous Batch Mode",
		title: "Cut Batch API Costs in Half",
		description:
			"Dispatch large catalogs, document archives, and backfills through official provider Batch APIs for up to 50% lower token costs. Background stage waves survive closing your laptop and sync downstream steps on one command.",
		points: [
			"Uses official 24-hour Batch APIs from OpenAI, Anthropic, Google Gemini, and OpenRouter.",
			"Estimates live synchronous cost first so you only wait for batch mode when savings matter.",
			"Automatically isolates rejected files so one corrupt image never aborts a 1,000-item wave.",
		],
		link: {
			text: "See how batch savings work",
			url: FEATURE_PATHS.batchProcessing,
		},
		media: <BatchWaveSavingsVisual />,
	},
];

export const FeaturesHubTimeline = () => (
	<Timeline3
		className="bg-background-subtle"
		heading="Five capabilities from first test to half-price production."
		description="Start with one small TypeScript step alongside your coding agent, verify outputs visually on localhost, and process large volumes at up to half the token cost."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Compare Tools", url: COMPARE_PATH },
		}}
		items={FEATURES_HUB_TIMELINE_ITEMS}
	/>
);

const FEATURES_HUB_FOUNDATIONS: readonly Feature43Item[] = [
	{
		eyebrow: "Local by default",
		heading: "Runs on localhost with local SQLite",
		description:
			"Your prompts, sample files, token costs, and run history stay inside a local .aqven folder in your repository with zero third-party data uploads.",
		icon: <HardDrive className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Provider-agnostic",
		heading: "Mix any model with fallback chains",
		description:
			"Combine OpenAI, Anthropic, Gemini, OpenRouter, or local models per step with automatic fallback chains when a provider rate-limits or blocks a file.",
		icon: <Layers className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Open source",
		heading: "Apache-2.0 TypeScript packages",
		description:
			"Built on VoltAgent and the Vercel AI SDK under the permissive Apache-2.0 license, ready to inspect, fork, and deploy anywhere Node.js runs.",
		icon: <Code2 className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const FeaturesHubFoundations = () => (
	<Feature43
		id="foundations"
		title="What stays true across every feature"
		features={FEATURES_HUB_FOUNDATIONS}
	/>
);

/* -------------------------------------------------------------------------- */
/*  Section 4.1: /features/agent-workflow/                                    */
/* -------------------------------------------------------------------------- */

export const AgentWorkflowHero = () => (
	<Hero1
		badge={{ text: "Step 1 of the Workflow · Coding Agents" }}
		heading="Give your coding agent real tests instead of raw log dumps."
		description="Every scaffolded project ships with an MCP server and six engineering skills for Claude Code, Cursor, Codex, and OpenCode. Your agent splits the task into small steps, tests one change at a time, and stops before spending real money."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Agent Docs", url: "/tooling/coding-agents/" },
		}}
		visual={<CaseSmokeGateVisual />}
	/>
);

const AGENT_WORKFLOW_GUARDRAILS: readonly Feature43Item[] = [
	{
		eyebrow: "Sharp context",
		heading: "Focused context instead of 50 MB JSON files",
		description:
			"Dedicated MCP summary and diff tools hand your agent the exact failing items and metric changes in three quick calls, keeping its context window sharp.",
		icon: <Terminal className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Real fixes",
		heading: "Blocked from faking passes in code",
		description:
			"Built-in project rules forbid your agent from hardcoding domain words or string replacements to disguise a weak prompt, so fixes actually generalize to new data.",
		icon: <ShieldCheck className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Spend control",
		heading: "Asks before spending API budget",
		description:
			"Your agent runs $0.00 offline checks and small 3-item tests on its own, then pauses and shows estimated costs before launching full datasets or batch runs.",
		icon: <Wallet className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const AgentWorkflowOutcomes = () => (
	<Feature43
		className="bg-background-subtle"
		title="What changes when your agent has guardrails"
		features={AGENT_WORKFLOW_GUARDRAILS}
	/>
);

const AGENT_WORKFLOW_STEPS: readonly Process1Step[] = [
	{
		step: "01",
		title: "Describe the goal and sample data",
		description:
			"Explain the automation task in plain language and point the agent to a handful of real input files.",
	},
	{
		step: "02",
		title: "Agree on small steps and contracts",
		description:
			"The agent proposes single-purpose steps with strict TypeScript input and output types.",
	},
	{
		step: "03",
		title: "Let the agent iterate on small tests",
		description:
			"The agent edits one variable per run, checks the score delta, and records a short note on what improved.",
	},
	{
		step: "04",
		title: "Review the visual diff and approve",
		description:
			"You check the browser UI in 30 seconds and approve the step once the numbers meet your production bar.",
	},
];

export const AgentWorkflowProcess = () => (
	<Process1
		heading="How you and your agent split the work"
		description="You set the quality bar and approve spend gates. Your coding agent runs the repetitive local checks in between."
		ctaText="Read coding-agent setup"
		ctaHref="/tooling/coding-agents/"
		steps={AGENT_WORKFLOW_STEPS}
	/>
);

export const AGENT_WORKFLOW_CODE_TABS: readonly CodeTab[] = [
	{
		id: "agent-mcp",
		title: "Pre-wired MCP & CLI check loop",
		subtitle:
			"Your coding agent validates offline for $0.00, runs a 3-item sample, and inspects structured diffs.",
		file: ".mcp.json",
		statusSummary:
			"$0.00 offline checks · 3-call MCP diagnosis · pauses for approval before scale",
		linkText: "Read coding-agent guide",
		linkHref: "/tooling/coding-agents/",
		code: `{
  "mcpServers": {
    "aqven": {
      "command": "npx",
      "args": ["aqven", "mcp"]
    }
  }
}

// Free checks first, then a 3-item live sample before asking your approval:
// $ npx aqven probe validate ticket-triage
// $ npx aqven probe test ticket-triage --dataset ./samples.json
// $ npx aqven probe run ticket-triage --dataset ./samples.json --smoke 3
// $ npx aqven note --run <run-id> "Tightened priority rule; 3/3 matched"`,
	},
];

/* -------------------------------------------------------------------------- */
/*  Section 4.2: /features/step-testing/                                      */
/* -------------------------------------------------------------------------- */

export const StepTestingHero = () => (
	<Hero1
		badge={{ text: "Step 2 of the Workflow · Small-Step Testing" }}
		heading="Prove each AI step on 3 real examples before you run 10,000."
		description="Catch missing rows, made-up IDs, and inconsistent answers while each test costs fractions of a cent. When you spot a new edge case, add a check and score yesterday's saved answers for $0.00."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Testing Docs", url: "/evaluate/checks-and-metrics/" },
		}}
		visual={<ProcessMissingDiffVisual />}
	/>
);

export const StepTestingCompare = () => (
	<Compare10
		className="bg-background-subtle"
		heading="Fix the broken step without breaking everything else"
		description="Isolating one clear job per step turns trial-and-error prompt edits into fast, repeatable checks."
		legacyTitle="Testing one giant prompt by eye"
		legacyVisual={<BeforeTerminalVisual />}
		legacyFeatures={[
			{
				text: "Re-running live API calls every time you add a validation rule.",
			},
			{
				text: "Missing 2 dropped rows buried inside a 40-row reply.",
			},
			{
				text: "Passing once by luck and failing on the next run.",
			},
		]}
		signalTitle="Testing isolated steps in AQVEN"
		signalVisual={<AfterAqvenVisual />}
		signalFeatures={[
			{
				text: "$0.00 instant re-scoring on already-saved model outputs (evaluate recompute).",
			},
			{
				text: "Automatic ID conservation and full row coverage checks.",
			},
			{
				text: "10-run consistency check that highlights the exact input that flips.",
			},
		]}
	/>
);

const STEP_TESTING_GUARANTEES: readonly Feature43Item[] = [
	{
		eyebrow: "Instant recompute",
		heading: "$0.00 re-checks on saved answers",
		description:
			"Write a new check or metric and run it across past outputs locally on disk with zero new model calls.",
		icon: <FileCheck2 className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "ID conservation",
		heading: "Zero silently dropped rows or made-up IDs",
		description:
			"Tie output IDs directly to the live input list so missing items or invented references trigger an immediate self-repair or clear failure.",
		icon: <ListChecks className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Repeated runs",
		heading: "Expose random answer flips across repeated runs",
		description:
			"Run the exact same examples 5 or 10 times to separate rock-solid inputs from borderline ones where the model changes its mind.",
		icon: <Repeat className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const StepTestingGuarantees = () => (
	<Feature43
		title="Three guarantees before a step joins your library"
		features={STEP_TESTING_GUARANTEES}
	/>
);

export const STEP_TESTING_CODE_TABS: readonly CodeTab[] = [
	{
		id: "step-contract",
		title: "Step contract & $0.00 saved-run recompute",
		subtitle:
			"Tie output IDs to live input records and re-score saved model answers locally without new API calls.",
		file: "inference.ts",
		statusSummary:
			"10 / 10 rows matched · 0 made-up IDs · $0.00 saved-answer recompute",
		linkText: "Read checks and metrics guide",
		linkHref: "/evaluate/checks-and-metrics/",
		code: `export const extractRows = defineInference({
  agent: extractorAgent,
  input: invoiceInputSchema,
  prompt: { template: "Extract every line item from {{rows}}." },
  allowedSets: { rowId: (input) => input.rows.map((r) => r.id) },
  output: withCompleteness(invoiceOutputSchema, {
    universe: "rowId",
    refs: (out) => out.items.map((item) => item.rowId),
  }),
});

// Added a new validation rule? Re-score yesterday's saved answers for $0.00:
// $ npx aqven evaluate recompute <run-id>`,
	},
];

/* -------------------------------------------------------------------------- */
/*  Section 4.3: /features/visual-studio/                                     */
/* -------------------------------------------------------------------------- */

const VISUAL_STUDIO_TIMELINE_ITEMS: readonly Timeline3Item[] = [
	{
		id: "compare-runs",
		eyebrow: "01 · Side-by-Side Run Comparison",
		title: "Compare two versions side by side",
		description:
			"See which items improved, which regressed, and how token cost changed after a prompt or model edit.",
		points: [
			"Lists newly matched records alongside any regressions in one view.",
			"Shows exact token cost and latency changes between baseline and candidate runs.",
		],
		link: { text: "Read Studio overview", url: "/tooling/" },
		media: (
			<StudioScreenshot
				name="crop-compare-kpis"
				alt="AQVEN Studio comparing two test runs side by side with matched item deltas, check statuses, and exact dollar costs"
			/>
		),
	},
	{
		id: "prompt-trace",
		eyebrow: "02 · Full Message Inspection",
		title: "Read the exact prompt the model saw",
		description:
			"Inspect injected enum descriptions, allowed IDs, structured output, latency, and cost down to fractions of a cent.",
		points: [
			"Displays every rendered system and user message sent to the provider.",
			"Captures validation repairs, retry attempts, and exact per-call token spend.",
		],
		link: { text: "Read trace inspection docs", url: "/tooling/" },
		media: (
			<StudioScreenshot
				name="crop-attempt-trace"
				alt="AQVEN Studio step view showing the rendered prompt, allowed input IDs, structured JSON reply, token counts, and call cost"
			/>
		),
	},
	{
		id: "multi-run-consistency",
		eyebrow: "03 · Repeated-Run Consistency",
		title: "Review multi-run consistency at a glance",
		description:
			"Filter straight to the one or two records that changed answers across repeated runs.",
		points: [
			"Highlights which inputs stay steady across 10 repeats and which ones flip.",
			"Click any flipping row to inspect the differing answers side by side.",
		],
		link: {
			text: "Read consistency testing docs",
			url: "/evaluate/checks-and-metrics/",
		},
		media: (
			<StudioScreenshot
				name="crop-ari-heatmap"
				alt="AQVEN Studio 10-run consistency heatmap highlighting identical runs alongside a single diverging run"
			/>
		),
	},
];

export const VisualStudioTimeline = () => (
	<Timeline3
		heading="Three browser views built for fast root-cause checks."
		description="Start the local web UI on your machine and move from a high-level run diff down to the exact prompt message in two clicks."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Studio Docs", url: "/tooling/" },
		}}
		items={VISUAL_STUDIO_TIMELINE_ITEMS}
	/>
);

/* -------------------------------------------------------------------------- */
/*  Section 4.4: /features/production-workflows/                              */
/* -------------------------------------------------------------------------- */

export const ProductionWorkflowsHero = () => (
	<Hero1
		badge={{ text: "Step 4 of the Workflow · Production Assembly" }}
		heading="Connect your tested steps into production without rewriting a line."
		description="Once each small step passes on real examples, chain them into one TypeScript workflow. Every step keeps its data checks, clear items finish automatically, and rare borderline cases pause cleanly for a human click."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: {
				text: "Workflow Docs",
				url: "/workflows/assembling-pipelines/",
			},
		}}
		visual={<ProcessShipPipelineVisual />}
	/>
);

const PRODUCTION_WORKFLOWS_OUTCOMES: readonly Feature43Item[] = [
	{
		eyebrow: "Same modules",
		heading: "Zero test-to-production rewrite",
		description:
			"Import the exact steps you tested locally and chain them in TypeScript; every check, metric, and model fallback chain carries over automatically.",
		icon: <Workflow className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Human review queue",
		heading: "Human review only on rare borderline items",
		description:
			"When 97 items pass checks and 3 look ambiguous, those 97 finish immediately while the 3 wait in your browser review queue for a quick approve or edit.",
		icon: <UserCheck className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Saved checkpoints",
		heading: "Restart failed steps without paying twice",
		description:
			"If step 4 fails on an unexpected format, update step 4 and restart from its saved checkpoint. Steps 1 through 3 stay completed and paid for.",
		icon: <RotateCcw className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const ProductionWorkflowsOutcomes = () => (
	<Feature43
		className="bg-background-subtle"
		title="Built for real customer data, where edge cases always happen"
		features={PRODUCTION_WORKFLOWS_OUTCOMES}
	/>
);

const PRODUCTION_WORKFLOWS_STEPS: readonly Process1Step[] = [
	{
		step: "01",
		title: "Run stage 1 and save checkpoint",
		description: "Validated output writes to disk before stage 2 begins.",
	},
	{
		step: "02",
		title: "Check quality gates at every boundary",
		description:
			"Passing items continue; failed or uncertain items either block or pause for human review based on your rule.",
	},
	{
		step: "03",
		title: "Resolve paused items in Studio or via API",
		description:
			"Edit or approve paused items in the browser workbench and resume from that exact stage.",
	},
];

export const ProductionWorkflowsProcess = () => (
	<Process1
		heading="How an item moves through a connected workflow"
		description="Every stage boundary persists verified outputs locally so clean items keep moving and edge cases never force a full restart."
		ctaText="Read workflow assembly guide"
		ctaHref="/workflows/assembling-pipelines/"
		steps={PRODUCTION_WORKFLOWS_STEPS}
	/>
);

export const PRODUCTION_WORKFLOWS_CODE_TABS: readonly CodeTab[] = [
	{
		id: "production-workflow",
		title: "Connected workflow & stage checkpoint retry",
		subtitle:
			"Chain tested steps, pause borderline items for human review, and retry downstream stages from saved checkpoints.",
		file: "pipeline.ts",
		statusSummary:
			"97 / 100 completed · 3 paused for review · checkpoint retry without re-paying Stage 1",
		linkText: "Read workflow assembly guide",
		linkHref: "/workflows/assembling-pipelines/",
		code: `import { definePipeline } from "@aqven/runtime";
import { probe as extractOrder } from "../../probes/order-extract";
import { probe as verifyTotals } from "../../probes/order-verify";

export const orderWorkflow = definePipeline({
  id: "orders.fulfillment",
  version: 1,
  prepareItems: loadOrderItems,
  execution: { mode: "settle", onCheckFail: "block" },
  build: ({ chain }) =>
    chain
      .andProbe(extractOrder, { id: "extract-order" })
      .andProbe(verifyTotals, {
        id: "verify-totals",
        onCheckFail: "suspend",
        adapt: ({ data }) => ({ order: data }),
      }),
});

// Retry a downstream stage from its saved checkpoint without re-running Stage 1:
// $ npx aqven pipeline retry <run-id> --stage verify-totals`,
	},
];

/* -------------------------------------------------------------------------- */
/*  Section 4.5: /features/batch-processing/                                  */
/* -------------------------------------------------------------------------- */

export const BatchProcessingHero = () => (
	<Hero1
		badge={{ text: "Step 5 of the Workflow · Asynchronous Batch Mode" }}
		heading="Process thousands of records for up to 50% less API cost."
		description="When your workflow passes on a small sample and you are ready to run a large catalog, document archive, or backfill, add one batch flag. AQVEN dispatches each stage wave through official provider Batch APIs in the background and resumes downstream steps as waves finish."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Batch Guide", url: "/workflows/batch-inference/" },
		}}
		visual={<BatchWaveSavingsVisual />}
	/>
);

export const BatchProcessingCompare = () => (
	<Compare10
		className="bg-background-subtle"
		heading="Same verified workflow, half the token bill on large runs"
		description="Keep urgent small runs synchronous, and send large background jobs through official 24-hour provider Batch APIs with one CLI flag."
		legacyTitle="Sending 10,000 items through live API calls"
		legacyFeatures={[
			{
				text: "Paying full synchronous token rates on background work that is not urgent.",
			},
			{
				text: "Hitting per-minute rate limits and keeping a terminal process alive for hours.",
			},
			{
				text: "Writing custom JSONL upload, polling, and result-matching scripts per provider.",
			},
		]}
		signalTitle="Running with --batch-detach in AQVEN"
		signalFeatures={[
			{
				text: "Up to 50% lower token pricing from official provider Batch APIs (completed within 24 hours).",
			},
			{
				text: "Detached background waves that survive closing your laptop and sync on one command.",
			},
			{
				text: "Automatic isolation of rejected files so one corrupt image never aborts a 1,000-item batch.",
			},
		]}
	/>
);

const BATCH_PROVIDER_DOCS = [
	{
		name: "OpenAI Batch API",
		href: "https://platform.openai.com/docs/guides/batch",
	},
	{
		name: "Anthropic Message Batches",
		href: "https://docs.anthropic.com/en/docs/build-with-claude/batch-processing",
	},
	{
		name: "Google Gemini Batch API",
		href: "https://ai.google.dev/gemini-api/docs/batch-mode",
	},
	{
		name: "OpenRouter /api/v1/batches",
		href: "https://openrouter.ai/docs/api-reference/batches",
	},
] as const;

const BATCH_PROCESSING_BENEFITS: readonly Feature43Item[] = [
	{
		eyebrow: "Documented pricing",
		heading: "Official 50% provider discounts, cited directly",
		description:
			"Uses the documented batch endpoints of OpenAI Batch API, Anthropic Message Batches, Google Gemini Batch API, and OpenRouter /api/v1/batches, each offering up to 50% off standard token prices.",
		secondary:
			"Completed asynchronously within each provider's standard 24-hour batch window.",
		icon: <Coins className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Economic gate",
		heading: "Smart cost check before you wait",
		description:
			"Your coding agent extrapolates expected live spend from your 3-item test first: it recommends immediate live execution on small $1 to $4 runs, and asks you to choose between instant live or half-price batch when savings actually matter.",
		icon: <Calculator className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Fault isolation",
		heading: "Bad-file quarantine protects the rest of the batch",
		description:
			"If a provider rejects one oversized PDF or blocked image inside a wave, AQVEN isolates that single item and submits the remaining clean items automatically.",
		icon: <ShieldAlert className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const BatchProcessingBenefits = () => (
	<div>
		<Feature43
			className="pb-10 lg:pb-12"
			title="Verifiable savings without custom batch plumbing"
			features={BATCH_PROCESSING_BENEFITS}
		/>
		<div className="container mx-auto max-w-6xl px-6 pb-20 lg:pb-24">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-background-subtle px-5 py-3.5 text-xs text-muted-foreground">
				<span className="font-medium text-foreground">
					Official 50% batch pricing documentation:
				</span>
				{BATCH_PROVIDER_DOCS.map((doc) => (
					<a
						key={doc.name}
						href={doc.href}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex items-center gap-1 font-mono text-xs text-foreground underline decoration-border underline-offset-4 transition-colors hover:text-brand hover:decoration-brand"
					>
						<span>{doc.name}</span>
						<ArrowUpRight className="size-3" aria-hidden="true" />
					</a>
				))}
			</div>
		</div>
	</div>
);

export const BATCH_PROCESSING_CODE_TABS: readonly CodeTab[] = [
	{
		id: "batch-routing",
		title: "Batch routing, $0.00 dry-run & detached launch",
		subtitle:
			"Test batch serialization and disconnect recovery offline for $0.00, then submit detached background waves.",
		file: "aqven.config.ts",
		statusSummary:
			"Up to 50% lower token rate · $0.00 disconnect dry-run · detached wave sync",
		linkText: "Read batch processing guide",
		linkHref: "/workflows/batch-inference/",
		code: `import { defineAqvenConfig } from "@aqven/runtime";
import { openaiBatchTransport } from "@aqven/runtime/batch/openai";

export default defineAqvenConfig({
  batch: {
    defaultTransport: "openai",
    transports: {
      openai: openaiBatchTransport({ completionWindow: "24h" }),
    },
  },
});

// 1. Offline $0.00 batch check & simulated disconnect recovery:
// $ npx aqven pipeline validate orders.fulfillment --batch
// $ npx aqven pipeline test orders.fulfillment --dataset ./orders.json --batch --simulate-disconnect
// 2. Dispatch detached background batch and sync waves anytime:
// $ npx aqven pipeline run orders.fulfillment --dataset ./orders.json --full --batch-detach
// $ npx aqven batch sync`,
	},
];
