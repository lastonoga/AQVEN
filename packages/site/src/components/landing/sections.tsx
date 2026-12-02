import { Compare10 } from "@/components/compare10";
import {
	CompareMatrix,
	LANDING_FEATURES,
	LANDING_PRODUCTS,
	MatrixLegend,
} from "@/components/landing/compare-matrix";
import { COMPARE_PATH } from "@/components/landing/compare-path";
import { QUICKSTART } from "@/components/landing/site-nav";
import { USE_CASES_PATH } from "@/components/landing/situations";
import {
	AfterAqvenVisual,
	BeforeTerminalVisual,
	ProcessMissingDiffVisual,
	ProcessPromptTraceVisual,
	ProcessShipPipelineVisual,
	ProcessSplitGraphVisual,
	StepAgentVisual,
	StepInspectVisual,
	StepShipVisual,
	StepSplitVisual,
	StudioAnyDataVisual,
	StudioRepSquaresVisual,
	StudioTraceResumeVisual,
} from "@/components/landing/visuals";
import { Process2, type Process2Step } from "@/components/process2";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight, Check, ChevronDown, X } from "lucide-react";

const CAPABILITIES: readonly string[] = [
	"TypeScript & Zod",
	"Built on VoltAgent",
	"Local Studio UI",
	"MCP for Claude Code & Codex",
	"Text, JSON & Images",
	"Runs locally",
];

const Section = ({
	className,
	children,
}: { className?: string; children: React.ReactNode }) => (
	<section className={cn("py-20 lg:py-24", className)}>
		<div className="container mx-auto px-6">{children}</div>
	</section>
);

export const TrustStrip = () => (
	<div className="border-y border-border bg-background-subtle">
		<div className="container mx-auto flex flex-wrap items-center justify-center gap-x-8 gap-y-2 px-6 py-4 font-mono text-xs text-muted-foreground">
			{CAPABILITIES.map((item) => (
				<span key={item} className="inline-flex items-center gap-2">
					<span
						className="size-1 rounded-full bg-brand/70"
						aria-hidden="true"
					/>
					{item}
				</span>
			))}
		</div>
	</div>
);

/** Unified split comparison frame (no double-nested white cards, zero eyebrow) */
export const BeforeAfter = () => (
	<Section>
		<div className="mx-auto max-w-5xl">
			<div className="max-w-2xl space-y-2">
				<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
					Stop shipping prompt-and-pray workflows.
				</h2>
				<p className="text-base text-muted-foreground">
					Most AI automations fail silently after launch. Catch bad outputs
					locally before real users ever see them.
				</p>
			</div>

			<div className="mt-10 grid overflow-hidden rounded-xl border border-border bg-card md:grid-cols-2 md:divide-x md:divide-border">
				<div className="flex flex-col gap-5 p-6 lg:p-8">
					<div className="flex items-center justify-between">
						<h3 className="inline-flex items-center gap-2 text-base font-semibold text-muted-foreground">
							<X className="size-4 text-destructive" aria-hidden="true" />{" "}
							Without AQVEN
						</h3>
						<span className="font-mono text-[11px] text-muted-foreground">
							PROMPT &amp; PRAY
						</span>
					</div>
					<BeforeTerminalVisual />
					<ul className="space-y-2 text-sm text-muted-foreground">
						<li>Skips records or invents IDs on real data.</li>
						<li>One prompt tweak quietly breaks other cases.</li>
						<li>Tests live in one tool, production rewritten in another.</li>
					</ul>
				</div>

				<div className="flex flex-col gap-5 border-t border-border bg-background-subtle/50 p-6 md:border-t-0 lg:p-8">
					<div className="flex items-center justify-between">
						<h3 className="inline-flex items-center gap-2 text-base font-semibold text-foreground">
							<Check className="size-4 text-emerald-600" aria-hidden="true" />{" "}
							With AQVEN
						</h3>
						<span className="font-mono text-[11px] font-medium text-brand">
							VERIFIED STEPS
						</span>
					</div>
					<AfterAqvenVisual />
					<ul className="space-y-2 text-sm text-foreground">
						<li>Blocks missing items and invented IDs automatically.</li>
						<li>Runs $0 offline checks and tiny samples before scaling.</li>
						<li>Snaps tested TypeScript steps straight into production.</li>
					</ul>
				</div>
			</div>

			<div className="mt-6 flex justify-end">
				<a
					href={USE_CASES_PATH}
					className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground transition-colors hover:text-brand"
				>
					See all 5 use cases{" "}
					<ArrowRight className="size-4" aria-hidden="true" />
				</a>
			</div>
		</div>
	</Section>
);

/** Open 4-column editorial hairline stepper (NO card boxes to break card repetition) */
const PROCESS_STEPS = [
	{
		num: "01",
		title: "Split into small steps",
		caption: "Isolate each task that genuinely needs an LLM.",
		visual: <StepSplitVisual />,
	},
	{
		num: "02",
		title: "Your agent tests",
		caption: "Claude Code or Codex edits one rule and runs free checks.",
		visual: <StepAgentVisual />,
	},
	{
		num: "03",
		title: "Inspect in Studio",
		caption: "Review prompts, diffs, costs, and flaky items locally.",
		visual: <StepInspectVisual />,
	},
	{
		num: "04",
		title: "Connect and ship",
		caption: "Snap proven steps into production without rewriting.",
		visual: <StepShipVisual />,
	},
] as const;

export const HowItWorks = () => (
	<Section>
		<div className="mx-auto max-w-6xl">
			<div className="max-w-2xl space-y-2">
				<p className="font-mono text-xs font-medium tracking-wider text-brand uppercase">
					How it works
				</p>
				<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
					Your coding agent runs the tests. You approve what ships.
				</h2>
			</div>
			<ol className="mt-12 grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
				{PROCESS_STEPS.map((step) => (
					<li
						key={step.num}
						className="flex flex-col gap-4 border-t-2 border-border pt-5"
					>
						<span className="font-mono text-xs font-semibold text-brand">
							{step.num}
						</span>
						{step.visual}
						<div className="space-y-1">
							<h3 className="text-base font-semibold tracking-tight">
								{step.title}
							</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								{step.caption}
							</p>
						</div>
					</li>
				))}
			</ol>
		</div>
	</Section>
);

/** Asymmetric 12-col Bento Grid (7+5 / 5+7) with real surface diversity (dark terminal + tinted + crisp card) */
export const StudioEvidence = () => (
	<Section className="bg-background-subtle">
		<div className="mx-auto max-w-5xl">
			<div className="max-w-2xl space-y-2">
				<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
					See what happened. Never guess.
				</h2>
				<p className="text-base text-muted-foreground">
					Local Studio shows every prompt, reply, cost, and unstable record in
					your browser.
				</p>
			</div>

			<div className="mt-10 grid gap-5 lg:grid-cols-12">
				{/* 7 cols: Star visual — 10-run RepSquares */}
				<div className="flex flex-col justify-between gap-5 rounded-xl border border-border bg-card p-6 lg:col-span-7">
					<div className="space-y-1">
						<h3 className="text-lg font-semibold tracking-tight">
							Spot flaky items across 10 runs
						</h3>
						<p className="text-sm text-muted-foreground">
							See which exact inputs pass every time and which ones keep
							flipping between runs.
						</p>
					</div>
					<StudioRepSquaresVisual />
				</div>

				{/* 5 cols: High-contrast dark terminal surface — $0 Offline Validation */}
				<div className="flex flex-col justify-between gap-5 rounded-xl border border-zinc-800 bg-surface-dark p-6 text-zinc-100 lg:col-span-5">
					<div className="space-y-1">
						<h3 className="text-lg font-semibold tracking-tight text-zinc-50">
							Catch broken wiring for $0
						</h3>
						<p className="text-sm text-zinc-400">
							Find missing variables, broken schemas, and bad config before
							spending a token.
						</p>
					</div>
					<div className="rounded-lg border border-zinc-800 bg-surface-dark-muted p-4 font-mono text-xs">
						<div className="mb-3 flex items-center justify-between text-[11px] text-zinc-400">
							<span>$ aqven probe validate</span>
							<span className="text-emerald-400">0 calls · $0.00</span>
						</div>
						<div className="flex flex-wrap gap-1.5">
							{[
								"prompt vars",
								"strict schema",
								"allowed IDs",
								"workflow DAG",
								"embedder",
							].map((pill) => (
								<span
									key={pill}
									className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-300"
								>
									<Check className="size-3" aria-hidden="true" /> {pill}
								</span>
							))}
						</div>
					</div>
				</div>

				{/* 5 cols: Soft tinted surface — Any data, any model */}
				<div className="flex flex-col justify-between gap-5 rounded-xl border border-brand-border bg-brand-soft/40 p-6 lg:col-span-5">
					<div className="space-y-1">
						<h3 className="text-lg font-semibold tracking-tight">
							Any data type. Full VoltAgent power.
						</h3>
						<p className="text-sm text-muted-foreground">
							Text, JSON, PDFs, or images. Override any model, guardrail, or
							similarity check in TypeScript.
						</p>
					</div>
					<StudioAnyDataVisual />
				</div>

				{/* 7 cols: Crisp card — Trace & One-Click Resume */}
				<div className="flex flex-col justify-between gap-5 rounded-xl border border-border bg-card p-6 lg:col-span-7">
					<div className="space-y-1">
						<h3 className="text-lg font-semibold tracking-tight">
							Trace any mistake and resume from there
						</h3>
						<p className="text-sm text-muted-foreground">
							Inspect the exact prompt and raw reply, fix one step, and resume
							without re-paying earlier steps.
						</p>
					</div>
					<StudioTraceResumeVisual />
				</div>
			</div>
		</div>
	</Section>
);

export const HomeCompare = () => (
	<Compare10
		heading="Stop shipping prompt-and-pray workflows."
		description="Catch skipped records, invented IDs, and flaky answers locally before real users see them."
		legacyTitle="Without AQVEN"
		signalTitle="With AQVEN"
		legacyVisual={<BeforeTerminalVisual />}
		signalVisual={<AfterAqvenVisual />}
		legacyFeatures={[
			{ text: "Skips records or invents IDs on real data." },
			{ text: "One prompt tweak quietly breaks other cases." },
			{ text: "Tests live in one tool, production rewritten in another." },
		]}
		signalFeatures={[
			{ text: "Blocks missing items and invented IDs automatically." },
			{ text: "Runs $0 offline checks and tiny samples before scaling." },
			{ text: "Snaps tested TypeScript steps straight into production." },
		]}
	/>
);

const HOME_PROCESS_STEPS: readonly Process2Step[] = [
	{
		step: "01",
		title: "Split into small steps",
		description:
			"Keep normal logic in TypeScript and isolate each task that genuinely needs an LLM. Start with one constrained call, partition rules, and strict contract checks.",
		visual: <ProcessSplitGraphVisual />,
	},
	{
		step: "02",
		title: "Your agent tests one change at a time",
		description:
			"Claude Code or Codex edits one rule, inspects exact field-gate misses in Missing from run, and proves the delta before touching full datasets.",
		visual: <ProcessMissingDiffVisual />,
	},
	{
		step: "03",
		title: "Inspect real results in Studio",
		description:
			"Review every rendered prompt, enum glossary, allowed ID set, structured reply, and token cost locally in Studio before approving the step.",
		visual: <ProcessPromptTraceVisual />,
	},
	{
		step: "04",
		title: "Connect working steps and ship",
		description:
			"Once coverage, partition ARI, and contract checks hold up across repeats, snap the exact same TypeScript workflow steps into production.",
		visual: <ProcessShipPipelineVisual />,
	},
];

export const HomeProcess = () => (
	<Process2
		id="workflow"
		heading="How it works"
		description="Your coding agent runs the fast tests. You inspect the evidence in Studio and approve what ships."
		ctaText="Get started"
		ctaUrl={QUICKSTART}
		steps={HOME_PROCESS_STEPS}
	/>
);

export const Comparison = () => (
	<Section>
		<div className="mx-auto max-w-5xl">
			<div className="flex flex-col items-start justify-between gap-4 md:flex-row md:items-end">
				<div className="max-w-2xl space-y-2">
					<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
						Traces watch production. AQVEN hardens the code you ship.
					</h2>
				</div>
				<Button variant="outline" asChild className="whitespace-nowrap">
					<a href={COMPARE_PATH}>Full comparison</a>
				</Button>
			</div>
			<div className="mt-8 flex flex-col gap-4">
				<CompareMatrix
					products={LANDING_PRODUCTS}
					features={LANDING_FEATURES}
					caption="AQVEN compared with tracing tools, eval libraries, and workflow builders"
				/>
				<MatrixLegend />
			</div>
		</div>
	</Section>
);

export type FaqItem = { readonly question: string; readonly answer: string };

export const FAQS: readonly FaqItem[] = [
	{
		question: "What is AQVEN built on?",
		answer:
			"TypeScript, Zod, and VoltAgent (@voltagent/core). VoltAgent handles LLM calls, routing, checkpoints, and built-in PII and prompt-injection guardrails. AQVEN adds structured testing, stability checks, local Studio UI, CLI, and MCP tools.",
	},
	{
		question: "Do I need a complex multi-agent workflow?",
		answer:
			"No. Start with a single LLM call and tighten your schema and prompt first. Only add batching, deduplication, review loops, or a second model when your test data shows a single call hit a ceiling.",
	},
	{
		question: "Does it work with images and non-text data?",
		answer:
			"Yes. Send multimodal inputs like images, PDFs, or JSON and write custom matchers, such as CLIP visual similarity or perceptual hashes, that work across merges, stability tests, and Studio.",
	},
	{
		question: "Do I have to rewrite tested steps for production?",
		answer:
			"No. Every tested step is already a real VoltAgent workflow module. Once each step works, connect them together and ship the exact same code.",
	},
	{
		question: "Do I need a cloud account?",
		answer:
			"No. Everything runs locally on your machine with your own API keys. Traces and SQLite history stay in your local .aqven folder.",
	},
];

export const FAQ = () => (
	<Section className="bg-background-subtle">
		<div className="mx-auto grid max-w-5xl gap-10 lg:grid-cols-12">
			<div className="space-y-2 lg:col-span-4">
				<h2 className="text-3xl font-semibold tracking-tight">
					Common questions.
				</h2>
				<p className="text-sm leading-relaxed text-muted-foreground">
					Straight answers on how AQVEN fits into your TypeScript stack.
				</p>
			</div>
			<dl className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card lg:col-span-8">
				{FAQS.map((item) => (
					<details key={item.question} className="group px-6 py-4">
						<summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-medium tracking-tight">
							<span>{item.question}</span>
							<ChevronDown
								className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-180"
								aria-hidden="true"
							/>
						</summary>
						<p className="mt-2.5 text-sm leading-relaxed text-muted-foreground">
							{item.answer}
						</p>
					</details>
				))}
			</dl>
		</div>
	</Section>
);
