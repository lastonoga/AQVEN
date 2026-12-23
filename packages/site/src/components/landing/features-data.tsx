import { Compare10 } from "@/components/compare10";
import { Feature15, type Feature15Item } from "@/components/feature15";
import { Feature16, type Feature16Item } from "@/components/feature16";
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
	BatchCostEngineMockup,
	CaseSmokeGateVisual,
	FEATURE_PILLAR_ICONS,
	FeaturesSystemMapMockup,
	OrchestratorRecoveryMockup,
	StudioRepSquaresVisual,
} from "@/components/landing/visuals";
import { Process1, type Process1Step } from "@/components/process1";
import { Stats8, type Stats8Item } from "@/components/stats8";
import { Timeline3, type Timeline3Item } from "@/components/timeline3";
import {
	ArrowUpRight,
	Calculator,
	Clock,
	Code2,
	Coins,
	Database,
	FileCheck2,
	FolderArchive,
	Gauge,
	HardDrive,
	HeartPulse,
	Layers,
	ListChecks,
	RefreshCw,
	Repeat,
	RotateCcw,
	ShieldAlert,
	ShieldCheck,
	Sparkles,
	Terminal,
	TrendingDown,
	UploadCloud,
	UserCheck,
	Wallet,
	Zap,
} from "lucide-react";
import type { ReactNode } from "react";

/* -------------------------------------------------------------------------- */
/*  Shared Feature Directory & Breadcrumbs                                    */
/* -------------------------------------------------------------------------- */

export interface FeatureDirectoryEntry {
	readonly id: string;
	readonly num: string;
	readonly title: string;
	readonly summary: string;
	readonly url: string;
	readonly icon: ReactNode;
}

export const FEATURE_DIRECTORY: readonly FeatureDirectoryEntry[] = [
	{
		id: "agent-workflow",
		num: "01",
		title: "AI Agent Workflow",
		summary:
			"Delegate 85% of step tuning to any coding agent under anti-cheat checks",
		url: FEATURE_PATHS.agentWorkflow,
		icon: FEATURE_PILLAR_ICONS.agent,
	},
	{
		id: "step-testing",
		num: "02",
		title: "Step Testing & Stability",
		summary:
			"Catch dropped rows and flipping answers on 3 items, and re-score for $0.00",
		url: FEATURE_PATHS.stepTesting,
		icon: FEATURE_PILLAR_ICONS.testing,
	},
	{
		id: "visual-studio",
		num: "03",
		title: "Local Visual Studio",
		summary:
			"Inspect any media file, diff runs, check Batch ROI, and export ZIPs locally",
		url: FEATURE_PATHS.visualStudio,
		icon: FEATURE_PILLAR_ICONS.studio,
	},
	{
		id: "production-workflows",
		num: "04",
		title: "Self-Healing Orchestrator",
		summary:
			"Recover crashed workers from saved checkpoints without paying twice",
		url: FEATURE_PATHS.productionWorkflows,
		icon: FEATURE_PILLAR_ICONS.orchestrator,
	},
	{
		id: "batch-processing",
		num: "05",
		title: "Automatic Batch API",
		summary:
			"Cut inference spend by 50–70% across official 24-hour provider Batch APIs",
		url: FEATURE_PATHS.batchProcessing,
		icon: FEATURE_PILLAR_ICONS.batch,
	},
];

export const FEATURES_HUB_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features" },
];

export const AGENT_WORKFLOW_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "AI Agent Workflow" },
];

export const STEP_TESTING_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Step Testing & Stability" },
];

export const VISUAL_STUDIO_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Local Visual Studio" },
];

export const PRODUCTION_WORKFLOWS_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Self-Healing Orchestrator" },
];

export const BATCH_PROCESSING_BREADCRUMBS: readonly BreadcrumbItem[] = [
	{ label: "Home", href: "/" },
	{ label: "Features", href: FEATURES_PATH },
	{ label: "Automatic Batch API" },
];

/* -------------------------------------------------------------------------- */
/*  /features/ Overview Hub                                                   */
/* -------------------------------------------------------------------------- */

export const FeaturesHubHero = () => (
	<Hero1
		badge={{ text: "AQVEN Beta · Features Overview" }}
		heading="Every piece between a fragile demo and 98% production stability."
		description="Five connected TypeScript capabilities let your coding agent tune steps, prove consistency, recover crashed runs, and cut inference bills by 50–70%."
		command="npx @aqven/create@latest my-project"
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Use Cases", url: USE_CASES_PATH },
		}}
		visual={<FeaturesSystemMapMockup items={FEATURE_DIRECTORY} />}
	/>
);

const FEATURES_HUB_TIMELINE_ITEMS: readonly Timeline3Item[] = [
	{
		id: "agent-workflow",
		eyebrow: "01 · Coding Agents",
		title: "AI Agent Workflow",
		description:
			"Connect OpenCode, Claude Code, Cursor, Codex, or any MCP and CLI agent to compact failure diffs and six workflow skills. Your agent climbs from a rough draft toward stability one variable at a time, then pauses before spending real budget.",
		points: [
			"Three-call MCP failure diffs keep your coding agent sharp instead of dumping 50 MB raw logs.",
			"Hard guardrails forbid hardcoding test words or domain strings to fake a high score.",
			"Benchmarks candidate models in seconds when prompt edits hit a model blind spot.",
		],
		link: {
			text: "Explore AI agent workflow",
			url: FEATURE_PATHS.agentWorkflow,
		},
		media: <CaseSmokeGateVisual />,
	},
	{
		id: "step-testing",
		eyebrow: "02 · Step Testing & Stability",
		title: "Step Testing & Stability",
		description:
			"Prove each small AI step on 3 real items while a run costs fractions of a cent. Add new validation rules anytime and score already-saved outputs on disk for $0.00.",
		points: [
			"Input-to-output ID conservation blocks silently dropped rows and invented references.",
			"Re-evaluate saved outputs against newly added rules with zero new API calls.",
			"Run 10-pass consistency matrices across any input modality to catch flipping answers.",
		],
		link: {
			text: "Explore step testing",
			url: FEATURE_PATHS.stepTesting,
		},
		media: <StudioRepSquaresVisual />,
	},
	{
		id: "visual-studio",
		eyebrow: "03 · Local Browser UI",
		title: "Local Visual Studio",
		description:
			"Open localhost to inspect rendered prompts, visual field diffs, video, audio, images, and PDFs alongside model answers, check Sync versus Batch ROI before launching, and export verified ZIP bundles.",
		points: [
			"Compare two prompt or model runs side by side to see exact improvements, regressions, and cent costs.",
			"Preview every modality your model accepts without uploading client files to a third-party cloud.",
			"Resolve the rare 2% paused human-review items and export clean JSON plus media archives.",
		],
		link: {
			text: "Tour Visual Studio",
			url: FEATURE_PATHS.visualStudio,
		},
		media: (
			<StudioScreenshot
				name="crop-hero-run"
				alt="AQVEN Visual Studio running on localhost showing matched items, passed checks, and exact token cost"
			/>
		),
	},
	{
		id: "production-workflows",
		eyebrow: "04 · Resilient Runtime",
		title: "Self-Healing Orchestrator",
		description:
			"Chain tested TypeScript steps directly into a local control plane with isolated worker processes, a central rate-limit broker, and automatic stage checkpoint recovery.",
		points: [
			"Detects worker crashes in under 50ms and resumes from the last saved SQLite stage checkpoint.",
			"Survives laptop sleep jumps and transient disconnects without re-paying for completed upstream stages.",
			"Hot-reloads edited TypeScript definitions without interrupting active runs.",
		],
		link: {
			text: "See self-healing orchestration",
			url: FEATURE_PATHS.productionWorkflows,
		},
		media: <OrchestratorRecoveryMockup />,
	},
	{
		id: "batch-processing",
		eyebrow: "05 · Cost Engine",
		title: "Automatic Batch API",
		description:
			"Dispatch high-volume waves through official 24-hour provider Batch APIs for an instant 50% token discount, reaching 50–70% lower total workflow spend when paired with right-sized per-step models and $0.00 cached wave reuse.",
		points: [
			"Works across OpenAI, Anthropic, Google Gemini, OpenRouter, and custom REST batch gateways.",
			"Automatically stages video, audio, images, and PDFs, and fails over to backup batch providers.",
			"Quarantines individual rejected items so one corrupt file never aborts a 1,000-item wave.",
		],
		link: {
			text: "See Batch API cost math",
			url: FEATURE_PATHS.batchProcessing,
		},
		media: <BatchCostEngineMockup />,
	},
];

export const FeaturesHubTimeline = () => (
	<Timeline3
		className="bg-background-subtle"
		heading="How five capabilities connect inside one repository."
		description="Start with a single three-item agent check and scale the exact same code to detached Batch API runs."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Compare Tools", url: COMPARE_PATH },
		}}
		items={FEATURES_HUB_TIMELINE_ITEMS}
	/>
);

const FEATURES_HUB_FOUNDATIONS: readonly Feature16Item[] = [
	{
		title: "100% local SQLite privacy",
		description:
			"Prompts, media blobs, checkpoints, and cent-level costs stay inside a local .aqven folder on your machine or server with zero required cloud accounts.",
		badge: "Zero cloud upload",
		icon: <HardDrive className="size-5" aria-hidden="true" />,
	},
	{
		title: "Every model and every modality",
		description:
			"Process text, documents, images, audio, video, and structured JSON across any Vercel AI SDK provider or local endpoint with automatic fallback chains.",
		badge: "Zero format limits",
		icon: <Layers className="size-5" aria-hidden="true" />,
	},
	{
		title: "Plain TypeScript files you own",
		description:
			"Built on VoltAgent, Zod, and the Vercel AI SDK. Keep every schema, step, check, and pipeline inside git with zero YAML DSL lock-in.",
		badge: "TypeScript & Zod",
		icon: <Code2 className="size-5" aria-hidden="true" />,
	},
];

export const FeaturesHubFoundations = () => (
	<Feature16
		id="foundations"
		heading="Three guarantees across every workload."
		description="Local SQLite privacy, any model or input modality, and plain TypeScript files you own."
		features={FEATURES_HUB_FOUNDATIONS}
	/>
);

/* -------------------------------------------------------------------------- */
/*  /features/agent-workflow/                                                 */
/* -------------------------------------------------------------------------- */

export const AgentWorkflowHero = () => (
	<Hero1
		badge={{ text: "Capability 01 · AI Coding Agents" }}
		heading="Delegate 85% of workflow tuning to your AI coding agent."
		description="Connect OpenCode, Claude Code, Cursor, Codex, or any MCP and CLI agent to real test metrics instead of raw 50 MB log dumps."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Agent Docs", url: "/tooling/coding-agents/" },
		}}
		visual={<CaseSmokeGateVisual />}
	/>
);

const AGENT_WORKFLOW_GUARDRAILS: readonly Feature16Item[] = [
	{
		title: "Three-call failure diffs instead of 50 MB logs",
		description:
			"Bounded MCP summary and trace tools hand your coding agent the exact failing records and metric deltas without overflowing its context window.",
		badge: "Sharp context",
		icon: <Terminal className="size-5" aria-hidden="true" />,
	},
	{
		title: "Blocked from hardcoding test answers",
		description:
			"Built-in workspace rules forbid domain string replacements and single-client shortcuts so improvements generalize across real customer sources.",
		badge: "Anti-cheat rules",
		icon: <ShieldCheck className="size-5" aria-hidden="true" />,
	},
	{
		title: "Pauses for approval before spending budget",
		description:
			"Your agent runs $0.00 offline checks and tiny 3-item samples freely, then calculates Sync versus Batch API spend and waits for your sign-off.",
		badge: "Spend gates",
		icon: <Wallet className="size-5" aria-hidden="true" />,
	},
];

export const AgentWorkflowOutcomes = () => (
	<Feature16
		className="bg-background-subtle"
		heading="Guardrails that keep autonomous agents honest."
		description="Left unchecked, coding agents optimize for looking right on one test sample rather than solving the real data problem."
		features={AGENT_WORKFLOW_GUARDRAILS}
	/>
);

const AGENT_WORKFLOW_STEPS: readonly Process1Step[] = [
	{
		step: "01",
		title: "Point your agent at real multimodal inputs",
		description:
			"Describe the business goal and drop in real text, documents, images, audio, or video samples so the agent slices the task into small typed steps.",
	},
	{
		step: "02",
		title: "Agent grinds through single-variable checks",
		description:
			"The coding agent edits one axis per run, re-scores newly added rules on saved answers for $0.00, and climbs from a rough 60% draft up to ~91%.",
	},
	{
		step: "03",
		title: "Steer past model ceilings in 30 seconds",
		description:
			"When prompt edits plateau, one quick visual check in Studio shows whether the active model is blind to your data so the agent can benchmark alternative models in seconds.",
	},
	{
		step: "04",
		title: "Lock in 10-run stability and approve scale",
		description:
			"Confirm 10-pass consistency in Studio and approve the Sync versus Batch API cost gate to run your full dataset.",
	},
];

export const AgentWorkflowProcess = () => (
	<Process1
		heading="How your agent climbs to 91% and you steer the jump to 98%."
		description="Your agent grinds through single-variable checks while you review 30-second visual diffs and approve spend gates."
		ctaText="Read coding-agent setup"
		ctaHref="/tooling/coding-agents/"
		steps={AGENT_WORKFLOW_STEPS}
	/>
);

export const AGENT_WORKFLOW_CODE_TABS: readonly CodeTab[] = [
	{
		id: "opencode",
		title: "OpenCode configuration",
		subtitle:
			"Scaffolded automatically so OpenCode connects to aqven mcp and all six skills.",
		file: "opencode.json",
		statusSummary: "Pre-wired out of the box · 128 KiB bounded MCP responses",
		linkText: "Read coding-agent guide",
		linkHref: "/tooling/coding-agents/",
		code: `{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "aqven": {
      "type": "local",
      "command": ["npx", "aqven", "mcp"]
    }
  }
}`,
	},
	{
		id: "mcp-json",
		title: "Claude Code & Cursor MCP",
		subtitle:
			"Standard .mcp.json plus .claude/skills and .agents/skills synced in one command.",
		file: ".mcp.json",
		statusSummary:
			"6 skills installed · refresh anytime via npm run skills:sync",
		linkText: "Read MCP tool reference",
		linkHref: "/reference/mcp/",
		code: `{
  "mcpServers": {
    "aqven": {
      "command": "npx",
      "args": ["aqven", "mcp"]
    }
  }
}`,
	},
	{
		id: "cli-loop",
		title: "Codex & any terminal CLI agent",
		subtitle:
			"$0.00 offline checks first, 3-item live sample second, saved-output recompute third.",
		file: "terminal",
		statusSummary: "$0.00 offline validate & recompute · mandatory smoke gate",
		linkText: "Read CLI reference",
		linkHref: "/reference/cli/",
		code: `$ npx aqven probe validate catalog-clean
$ npx aqven probe test catalog-clean --dataset ./samples.json
$ npx aqven probe run catalog-clean --dataset ./samples.json --smoke 3
$ npx aqven evaluate recompute <run-id>
$ npx aqven note --run <run-id> "Benchmarked 7 models; switched to winner"`,
	},
];

/* -------------------------------------------------------------------------- */
/*  /features/step-testing/                                                   */
/* -------------------------------------------------------------------------- */

export const StepTestingHero = () => (
	<Hero1
		badge={{ text: "Capability 02 · Step Testing & Stability" }}
		heading="Catch dropped records and flipping answers on 3 items, not 10,000."
		description="Prove each small AI step while a run costs fractions of a cent, and re-score newly added rules on saved outputs for $0.00."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Testing Docs", url: "/evaluate/checks-and-metrics/" },
		}}
		visual={<StudioRepSquaresVisual />}
	/>
);

export const StepTestingCompare = () => (
	<Compare10
		className="bg-background-subtle"
		heading="Fix the broken edge case without breaking yesterday's wins."
		description="Isolating one clear data contract per step turns blind prompt edits into fast, repeatable checks."
		legacyTitle="Testing one giant prompt by eye"
		legacyFeatures={[
			{
				text: "Paying for fresh live API calls every time you add a validation rule.",
			},
			{
				text: "Missing two silently dropped rows buried inside a forty-row reply.",
			},
			{
				text: "Passing once by luck today and flipping answers on tomorrow's run.",
			},
		]}
		signalTitle="Testing isolated steps in AQVEN"
		signalFeatures={[
			{
				text: "$0.00 instant re-scoring on already-saved model outputs on disk.",
			},
			{
				text: "Automatic input-to-output ID conservation and full row completeness.",
			},
			{
				text: "10-run consistency check that highlights the exact record that flips.",
			},
		]}
	/>
);

const STEP_TESTING_GUARANTEES: readonly Feature43Item[] = [
	{
		eyebrow: "Instant recompute",
		heading: "$0.00 re-checks on saved answers",
		description:
			"Add a new validation rule or metric and run it across yesterday's saved outputs locally with zero new API calls.",
		icon: <FileCheck2 className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "ID conservation",
		heading: "Zero silently dropped rows or invented IDs",
		description:
			"Bind output IDs directly to the live input set so missing items or hallucinated references trigger immediate self-repair.",
		icon: <ListChecks className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "10x repeatability",
		heading: "Expose flipping answers across repeated runs",
		description:
			"Repeat the exact same multimodal inputs 10 times to separate rock-solid records from borderline ones that flip.",
		icon: <Repeat className="size-5 text-brand" aria-hidden="true" />,
	},
];

export const StepTestingGuarantees = () => (
	<Feature43
		title="Three proofs required before a step reaches production."
		description="Zero invented IDs, instant local re-scoring at $0.00, and 10-run consistency matrices across any input modality."
		features={STEP_TESTING_GUARANTEES}
	/>
);

export const STEP_TESTING_CODE_TABS: readonly CodeTab[] = [
	{
		id: "step-contract",
		title: "Step contract & $0.00 saved-run recompute",
		subtitle:
			"Lock output IDs to live input records and re-score saved outputs locally with zero API calls.",
		file: "inference.ts",
		statusSummary:
			"10 / 10 rows matched · 0 invented IDs · $0.00 saved-answer recompute",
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
/*  /features/visual-studio/                                                  */
/* -------------------------------------------------------------------------- */

const VISUAL_STUDIO_CAPABILITY_ITEMS: readonly Feature15Item[] = [
	{
		title: "Preview every modality inline next to the answer",
		description:
			"Inspect video, audio, photos, scanned PDFs, and structured tables side by side with the exact model output and score.",
		badge: "All LLM modalities",
		icon: <Sparkles className="size-5" aria-hidden="true" />,
	},
	{
		title: "Compare Live Sync versus Batch API spend before launch",
		description:
			"Studio's launch drawer extrapolates your 3-item test cost across the full dataset so you see exact dollar savings upfront.",
		badge: "Batch ROI gate",
		icon: <Calculator className="size-5" aria-hidden="true" />,
	},
	{
		title: "Review only the rare 2% paused edge cases",
		description:
			"Clean records finish automatically while ambiguous items wait in a focused browser workbench for one quick approve or edit.",
		badge: "Human review queue",
		icon: <UserCheck className="size-5" aria-hidden="true" />,
	},
	{
		title: "Retry failed items live and export streaming ZIPs",
		description:
			"Retry individual failed records while sibling items keep running, then download verified JSON outputs and local media as one ZIP.",
		badge: "One-click ZIP",
		icon: <FolderArchive className="size-5" aria-hidden="true" />,
	},
];

export const VisualStudioCapabilities = () => (
	<Feature15
		className="bg-background-subtle"
		heading="Spot why a model failed in thirty seconds."
		description="Everything stored in your local .aqven SQLite database renders live as your agent runs experiments."
		features={VISUAL_STUDIO_CAPABILITY_ITEMS}
	/>
);

const VISUAL_STUDIO_TIMELINE_ITEMS: readonly Timeline3Item[] = [
	{
		id: "compare-runs",
		eyebrow: "01 · Side-by-Side Run Comparison",
		title: "Compare two prompt or model versions side by side",
		description:
			"See right away which records improved, which regressed, and how latency and cent-level token spend changed.",
		points: [
			"Lists newly fixed records alongside any regressions on one screen.",
			"Tracks exact dollar cost and check status deltas between baseline and candidate runs.",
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
		eyebrow: "02 · Full Message & Repair Trace",
		title: "Read the exact prompt and allowed IDs the model saw",
		description:
			"Inspect rendered system and user messages, injected enum definitions, schema repair attempts, and per-call cost.",
		points: [
			"Shows every message, media attachment, and allowed ID list sent to the provider.",
			"Lets you restart from a saved stage checkpoint after fixing a downstream rule.",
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
		title: "Pinpoint flipping records across 10 repeated runs",
		description:
			"Filter straight to the single borderline record that changed answers across repeated executions.",
		points: [
			"Separates steady inputs from flipping inputs at a glance.",
			"Click any flipping row to compare the differing model answers side by side.",
		],
		link: {
			text: "Read stability matrix docs",
			url: "/evaluate/stability/",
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
		heading="From high-level campaign health down to the exact prompt message."
		description="Compare prompt or model versions side by side, resolve paused human-review items, and download clean output bundles."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Studio Docs", url: "/tooling/" },
		}}
		items={VISUAL_STUDIO_TIMELINE_ITEMS}
	/>
);

/* -------------------------------------------------------------------------- */
/*  /features/production-workflows/ (Self-Healing Orchestrator)               */
/* -------------------------------------------------------------------------- */

export const ProductionWorkflowsHero = () => (
	<Hero1
		badge={{ text: "Capability 04 · Self-Healing Orchestrator" }}
		heading="An orchestrator that heals crashed runs without paying twice."
		description="Chain your tested TypeScript steps into a resilient local control plane that recovers interrupted workers from saved checkpoints and pauses only rare edge cases for human review."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: {
				text: "Pipeline Docs",
				url: "/workflows/assembling-pipelines/",
			},
		}}
		visual={<OrchestratorRecoveryMockup />}
	/>
);

const PRODUCTION_WORKFLOWS_STATS: readonly Stats8Item[] = [
	{
		id: "crash-detect",
		value: "< 50ms",
		label: "Worker crash detection and automatic checkpoint takeover.",
		icon: <HeartPulse className="size-4" aria-hidden="true" />,
	},
	{
		id: "zero-respend",
		value: "$0.00",
		label: "Re-spend on completed upstream stages during retries.",
		icon: <RotateCcw className="size-4" aria-hidden="true" />,
	},
	{
		id: "sleep-guard",
		value: "0",
		label: "Lost items across laptop sleep jumps or brief network blips.",
		icon: <ShieldCheck className="size-4" aria-hidden="true" />,
	},
	{
		id: "hot-reload",
		value: "100%",
		label: "In-process code hot-reload without killing active runs.",
		icon: <Zap className="size-4" aria-hidden="true" />,
	},
];

export const ProductionWorkflowsStats = () => (
	<Stats8
		className="bg-background-subtle"
		heading="Engineered for long, messy runs that cannot afford to restart from zero."
		description="Isolated worker pods, SQLite stage checkpoints, and a central rate-limit broker keep multi-hour campaigns moving."
		link={{
			text: "Read pipeline orchestration docs",
			url: "/workflows/assembling-pipelines/",
		}}
		stats={PRODUCTION_WORKFLOWS_STATS}
	/>
);

const PRODUCTION_WORKFLOWS_OUTCOMES: readonly Feature15Item[] = [
	{
		title: "In-place stage checkpoint recovery",
		description:
			"When step 4 fails on an unexpected input, fix step 4 and resume from disk. Steps 1 through 3 stay completed and paid for.",
		badge: "Saved SQLite state",
		icon: <RotateCcw className="size-5" aria-hidden="true" />,
	},
	{
		title: "Central rate-limit and concurrency broker",
		description:
			"All concurrent workers, CLI runs, and Studio launches share one adaptive concurrency governor and 429 cooldown shield.",
		badge: "LlmBroker",
		icon: <Gauge className="size-5" aria-hidden="true" />,
	},
	{
		title: "Human review only on the rare 2% borderline items",
		description:
			"Passing records finish immediately while uncertain records pause at zero idle token cost for a quick human decision in Studio.",
		badge: "Zero-token pause",
		icon: <UserCheck className="size-5" aria-hidden="true" />,
	},
	{
		title: "Cohort barriers and streaming ZIP exports",
		description:
			"Regroup variable-latency steps cleanly before batch waves, retry failed items while siblings are still running, and export clean ZIP bundles.",
		badge: "JSON + media ZIP",
		icon: <FolderArchive className="size-5" aria-hidden="true" />,
	},
];

export const ProductionWorkflowsOutcomes = () => (
	<Feature15
		heading="Production resilience built straight into your local runtime."
		description="No external queue servers or rewrite required when moving from a three-item smoke test to thousands of records."
		features={PRODUCTION_WORKFLOWS_OUTCOMES}
	/>
);

export const PRODUCTION_WORKFLOWS_CODE_TABS: readonly CodeTab[] = [
	{
		id: "production-workflow",
		title: "Self-healing pipeline & in-place stage retry",
		subtitle:
			"Chain tested steps, pause borderline items for review, and recover failed downstream stages from checkpoints.",
		file: "pipeline.ts",
		statusSummary:
			"<50ms crash recovery · 98 / 100 completed · 2 paused for review · $0 Stage 1 reuse",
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

// Retry a downstream stage from its saved checkpoint without re-paying Stage 1:
// $ npx aqven pipeline retry <run-id> --stage verify-totals
// $ npx aqven pipeline export <run-id> --out ./results --include-media`,
	},
];

/* -------------------------------------------------------------------------- */
/*  /features/batch-processing/ (Automatic Batch API & 50-70% Cost Engine)    */
/* -------------------------------------------------------------------------- */

export const BatchProcessingHero = () => (
	<Hero1
		badge={{ text: "Capability 05 · Automatic Batch API" }}
		heading="Cut inference spend by 50–70% automatically."
		description="Dispatch high-volume stage waves through official 24-hour provider Batch APIs for an instant 50% discount, amplified by right-sized step models and $0.00 checkpoint caching."
		buttons={{
			primary: { text: "Start in 2 Minutes", url: QUICKSTART },
			secondary: { text: "Batch Guide", url: "/workflows/batch-inference/" },
		}}
		visual={<BatchCostEngineMockup />}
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

const BATCH_PROCESSING_STATS: readonly Stats8Item[] = [
	{
		id: "official-discount",
		value: "50%",
		label: "Official token discount on asynchronous provider Batch APIs.",
		icon: <Coins className="size-4" aria-hidden="true" />,
	},
	{
		id: "total-drop",
		value: "50–70%",
		label: "Total workflow spend drop with per-step model sizing and $0 cache.",
		icon: <TrendingDown className="size-4" aria-hidden="true" />,
	},
	{
		id: "wave-cache",
		value: "$0.00",
		label: "Prior-wave and completed stage checkpoint hydration on retries.",
		icon: <Database className="size-4" aria-hidden="true" />,
	},
	{
		id: "detached-window",
		value: "24h",
		label: "Detached completion window; close your laptop at $0 idle RAM.",
		icon: <Clock className="size-4" aria-hidden="true" />,
	},
];

export const BatchProcessingStats = () => (
	<Stats8
		className="bg-background-subtle"
		heading="Transparent math behind every dollar saved."
		description="Studio calculates your exact live cost versus Batch API savings before you approve a full run."
		stats={BATCH_PROCESSING_STATS}
		footer={
			<div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-card px-5 py-3.5 text-xs text-muted-foreground">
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
		}
	/>
);

export const BatchProcessingCompare = () => (
	<Compare10
		heading="Same verified workflow, a fraction of the token bill."
		description="Keep small interactive tests instant, and hand large backfills to detached background batch waves with one CLI flag."
		legacyTitle="Sending 10,000 items through live 1x calls"
		legacyFeatures={[
			{
				text: "Paying full synchronous token rates on background jobs that are not urgent.",
			},
			{
				text: "Hitting per-minute rate limits and keeping a terminal process alive for hours.",
			},
			{
				text: "Losing an entire batch submission when one oversized or corrupt file is rejected.",
			},
		]}
		signalTitle="Running with --batch-detach in AQVEN"
		signalFeatures={[
			{
				text: "50% lower official Batch API rates plus lighter per-step models and $0 wave reuse.",
			},
			{
				text: "Detached transactional outbox waves that survive closing your laptop.",
			},
			{
				text: "Automatic backup provider failover and single-item quarantine for bad files.",
			},
		]}
	/>
);

const BATCH_PROCESSING_FEATURES: readonly Feature15Item[] = [
	{
		title: "Smart Sync versus Batch ROI gate",
		description:
			"Extrapolates expected spend from your 3-item test first: runs tiny $2 jobs live right away, and recommends --batch when dollar savings matter.",
		badge: "Economic ROI check",
		icon: <Calculator className="size-5" aria-hidden="true" />,
	},
	{
		title: "Automatic multimodal blob staging",
		description:
			"Deduplicates local video, audio, images, and PDFs by SHA-256 and uploads presigned URLs automatically when a batch endpoint requires them.",
		badge: "All media types",
		icon: <UploadCloud className="size-5" aria-hidden="true" />,
	},
	{
		title: "Batch-to-batch provider failover",
		description:
			"Rotates across backup batch provider pins automatically if a primary upstream rejects a wave or experiences an outage.",
		badge: "Durable outbox",
		icon: <RefreshCw className="size-5" aria-hidden="true" />,
	},
	{
		title: "Bad-file quarantine protects the wave",
		description:
			"If a provider rejects one corrupt document or blocked image, AQVEN isolates that single item so the other 999 records complete normally.",
		badge: "Fault isolation",
		icon: <ShieldAlert className="size-5" aria-hidden="true" />,
	},
];

export const BatchProcessingBenefits = () => (
	<Feature15
		className="bg-background-subtle"
		heading="Multimodal staging, provider failover, and bad-file quarantine included."
		description="Automatically stage video, audio, images, and PDFs for batch endpoints, switch to backup batch providers on outage, and isolate corrupt items so a 1,000-item wave never aborts."
		features={BATCH_PROCESSING_FEATURES}
	/>
);

export const BATCH_PROCESSING_CODE_TABS: readonly CodeTab[] = [
	{
		id: "batch-routing",
		title: "Batch routing, provider failover & $0.00 dry-run",
		subtitle:
			"Validate batch readiness and disconnect recovery for $0.00, then submit detached waves.",
		file: "aqven.config.ts",
		statusSummary:
			"50–70% lower workflow cost · backup provider failover · $0.00 dry-run",
		linkText: "Read batch processing guide",
		linkHref: "/workflows/batch-inference/",
		code: `import { createHttpBatchTransport, defineAqvenConfig } from "@aqven/runtime";

export default defineAqvenConfig({
  batch: {
    defaultTransport: "openrouter",
    transports: {
      openrouter: createHttpBatchTransport({
        id: "openrouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: () => process.env.OPENROUTER_API_KEY,
      }),
    },
    routes: {
      "openrouter|deepseek/deepseek-chat-v3": {
        providerPin: "morph/fp8",
        fallbackProviderPins: ["deepinfra/fp8"],
      },
    },
  },
});

// 1. Offline $0.00 batch check & simulated disconnect recovery:
// $ npx aqven pipeline validate catalog.enrich --batch
// $ npx aqven pipeline test catalog.enrich --dataset ./sources.json --batch --simulate-disconnect
// 2. Dispatch detached background batch waves:
// $ npx aqven pipeline run catalog.enrich --dataset ./sources.json --full --batch-detach`,
	},
];
