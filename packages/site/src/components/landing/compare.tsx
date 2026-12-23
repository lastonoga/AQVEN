import { Feature15, type Feature15Item } from "@/components/feature15";
import {
	ALL_FEATURES,
	ALL_PRODUCTS,
	CompareMatrix,
	MatrixLegend,
} from "@/components/landing/compare-matrix";
import { cn } from "cn";
import {
	Activity,
	CircleAlert,
	FlaskConical,
	ShieldCheck,
	Workflow,
} from "lucide-react";
import type { ReactNode } from "react";

const CATEGORY_FEATURES: readonly Feature15Item[] = [
	{
		badge: "Production Observability",
		title: "LangSmith, Langfuse, Arize Phoenix",
		description:
			"Choose these when your application is already live and your team needs a hosted cloud dashboard to monitor customer traffic, latency, and live user sessions.",
		icon: <Activity className="size-5 text-foreground" aria-hidden="true" />,
	},
	{
		badge: "Standalone Eval Runners",
		title: "promptfoo, DeepEval",
		description:
			"Choose these when you want language-agnostic YAML or Python red-teaming and single-prompt benchmarks separate from how your production backend runs.",
		icon: <FlaskConical className="size-5" aria-hidden="true" />,
	},
	{
		badge: "Visual Builders & Graph SDKs",
		title: "n8n, LangGraph",
		description:
			"Choose these when you want a drag-and-drop canvas or low-level graph state machine and plan to wire your own coding-agent checks, flip tests, and Batch API staging.",
		icon: <Workflow className="size-5" aria-hidden="true" />,
	},
	{
		badge: "Agent + Studio + Runtime",
		title: "AQVEN (Built on VoltAgent & Vercel AI SDK)",
		description:
			"Choose AQVEN when you want your coding agent to push multi-step TypeScript workflows to 98% stability locally, verify visually in Studio, and run self-healing Batch API waves for 50–70% less.",
		icon: (
			<ShieldCheck
				className="size-5 text-emerald-600 dark:text-emerald-400"
				aria-hidden="true"
			/>
		),
	},
];

const NOT_FOR: readonly string[] = [
	"You only need passive cloud log monitoring on an application that is already live: choose Langfuse, LangSmith, or Arize Phoenix.",
	"You need a hosted multi-seat SaaS cloud dashboard today: AQVEN Studio runs locally on your machine or your own server.",
	"You want a drag-and-drop no-code canvas instead of TypeScript files in git: choose n8n.",
];

type Lens = {
	readonly tool: string;
	readonly answers: string;
	readonly strong: boolean;
};

const LENSES: readonly Lens[] = [
	{
		tool: "Production Tracers",
		answers: "What happened in live customer traffic?",
		strong: false,
	},
	{
		tool: "Prompt Eval Runners",
		answers: "How did one isolated prompt template score?",
		strong: false,
	},
	{
		tool: "Builders & Graph SDKs",
		answers: "How do I wire workflow nodes or agent state by hand?",
		strong: false,
	},
	{
		tool: "AQVEN",
		answers:
			"Can my AI agent push this multi-step workflow to 98% locally and run it 50–70% cheaper in batch production?",
		strong: true,
	},
];

const CompareLenses = () => (
	<div className="w-full overflow-hidden rounded-2xl border border-border bg-card shadow-2xs">
		<div className="grid grid-cols-1 gap-1 border-b border-border bg-muted/40 px-6 py-3 text-left font-mono text-xs text-muted-foreground sm:grid-cols-[11.5rem_1fr] sm:gap-5">
			<span>Tool category</span>
			<span>Primary question answered</span>
		</div>
		<ol className="divide-y divide-border">
			{LENSES.map((lens) => (
				<li
					key={lens.tool}
					className={cn(
						"grid grid-cols-1 gap-1.5 px-6 py-3.5 text-left sm:grid-cols-[11.5rem_1fr] sm:items-baseline sm:gap-5",
						lens.strong ? "bg-brand-soft/40" : "",
					)}
				>
					<span
						className={cn(
							"font-mono text-xs sm:text-sm",
							lens.strong
								? "font-semibold text-brand"
								: "text-muted-foreground",
						)}
					>
						{lens.tool}
					</span>
					<span
						className={cn(
							"text-sm leading-relaxed",
							lens.strong
								? "font-semibold text-foreground"
								: "text-muted-foreground",
						)}
					>
						{lens.answers}
					</span>
				</li>
			))}
		</ol>
	</div>
);

export const compareHeroVisual = <CompareLenses />;

const Section = ({
	id,
	className,
	children,
}: { id?: string; className?: string; children: ReactNode }) => (
	<section id={id} className={cn("scroll-mt-20 py-18 lg:py-24", className)}>
		<div className="container mx-auto px-6">{children}</div>
	</section>
);

export const WhoDoesWhat = () => (
	<Feature15
		id="categories"
		className="bg-background-subtle"
		heading="Pick the right tool for the job you are hiring it to do."
		description="Many teams keep Langfuse or LangSmith on live customer traffic while building, stabilizing, and batch-running workflows locally in AQVEN."
		features={CATEGORY_FEATURES}
	/>
);

export const ComparisonAtGlance = () => (
	<Section id="at-a-glance">
		<div className="mx-auto max-w-6xl">
			<div className="max-w-2xl space-y-2.5">
				<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
					Capability comparison side by side.
				</h2>
				<p className="text-base leading-relaxed text-muted-foreground">
					Including coding-agent anti-cheat harnesses, 10-run stability
					matrices, self-healing checkpoint orchestration, and multi-stage Batch
					API execution.
				</p>
			</div>
			<div className="mt-10 flex flex-col gap-4">
				<CompareMatrix
					products={ALL_PRODUCTS}
					features={ALL_FEATURES}
					caption="AQVEN compared with production tracing platforms, standalone prompt eval runners, visual builders, and agent frameworks"
				/>
				<MatrixLegend />
				<p className="text-center text-xs text-muted-foreground/80">
					Verified against public documentation, December 2026.
				</p>
			</div>
		</div>
	</Section>
);

export const UseTogether = () => (
	<Section id="together" className="bg-background-subtle">
		<div className="mx-auto grid max-w-6xl items-start gap-10 lg:grid-cols-2">
			<div className="flex flex-col gap-3">
				<h2 className="text-3xl font-semibold tracking-tight text-balance">
					Use them together
				</h2>
				<p className="text-base leading-relaxed text-muted-foreground">
					Keep your production tracing dashboard if you already run Langfuse,
					LangSmith, or Arize Phoenix on live customer sessions. Use AQVEN
					locally with your coding agent to push multi-step TypeScript workflows
					to 98% stability and run high-volume Batch API waves at 50–70% lower
					cost.
				</p>
			</div>
			<div className="flex items-start gap-3 rounded-xl border border-border bg-card px-6 py-5">
				<CircleAlert
					className="mt-1 size-4 shrink-0 text-brand"
					aria-hidden="true"
				/>
				<div className="flex flex-col gap-3">
					<h3 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
						When AQVEN is the wrong choice
					</h3>
					<ul className="flex flex-col gap-2 text-sm leading-relaxed text-foreground/90">
						{NOT_FOR.map((line) => (
							<li key={line}>{line}</li>
						))}
					</ul>
				</div>
			</div>
		</div>
	</Section>
);
