import { Feature43, type Feature43Item } from "@/components/feature43";
import {
	ALL_FEATURES,
	ALL_PRODUCTS,
	CompareMatrix,
	MatrixLegend,
} from "@/components/landing/compare-matrix";
import { cn } from "cn";
import { Activity, CircleAlert, FlaskConical, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";

const CATEGORY_FEATURES: readonly Feature43Item[] = [
	{
		eyebrow: "Production Observability",
		heading: "LangSmith, Langfuse, Arize Phoenix",
		description:
			"Choose these when your application is already live and your team needs a hosted cloud dashboard to monitor customer traffic, latency, and live user sessions. Many teams keep Langfuse or LangSmith in production while building and hardening steps locally in AQVEN.",
		icon: <Activity className="size-5 text-foreground" aria-hidden="true" />,
	},
	{
		eyebrow: "Standalone Prompt Runners",
		heading: "promptfoo, DeepEval",
		description:
			"Choose these when you want language-agnostic YAML or Python red-teaming and prompt benchmarks independent of how your production backend is orchestrated.",
		icon: <FlaskConical className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "Local Workflow Engineering",
		heading: "AQVEN (Built on VoltAgent & Vercel AI SDK)",
		description:
			"Choose AQVEN when you are building multi-step AI automation in TypeScript and want your coding agent to test each step locally, reuse those exact steps in a durable workflow with human review, and run large batches for up to 50% less.",
		icon: (
			<ShieldCheck className="size-5 text-emerald-400" aria-hidden="true" />
		),
	},
];

const NOT_FOR: readonly string[] = [
	"You only need passive cloud log monitoring on an application that is already live: choose Langfuse, LangSmith, or Arize Phoenix.",
	"You need a hosted multi-seat SaaS dashboard in the cloud today: AQVEN Studio runs locally on your machine.",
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
		answers: "What happened in live traffic?",
		strong: false,
	},
	{
		tool: "Prompt Eval Runners",
		answers: "How did this prompt template score?",
		strong: false,
	},
	{
		tool: "AQVEN",
		answers:
			"Does every step hold up on real data, and can I run this exact workflow at half the batch cost?",
		strong: true,
	},
];

const CompareLenses = () => (
	<div className="w-full overflow-hidden rounded-xl border border-border bg-card shadow-2xs">
		<div className="grid grid-cols-1 gap-1 border-b border-border bg-muted/40 px-6 py-3 text-left font-mono text-xs text-muted-foreground sm:grid-cols-[10.5rem_1fr] sm:gap-5">
			<span>Tool category</span>
			<span>Primary question answered</span>
		</div>
		<ol className="divide-y divide-border">
			{LENSES.map((lens) => (
				<li
					key={lens.tool}
					className={cn(
						"grid grid-cols-1 gap-1.5 px-6 py-4 text-left sm:grid-cols-[10.5rem_1fr] sm:items-baseline sm:gap-5",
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
	<section id={id} className={cn("scroll-mt-20 py-16 lg:py-24", className)}>
		<div className="container mx-auto px-6">{children}</div>
	</section>
);

export const WhoDoesWhat = () => (
	<Feature43
		id="categories"
		className="bg-background-subtle"
		title="Which tool category fits which job"
		description="Each category solves a distinct part of shipping reliable AI software. Pick the tool built for your stage and stack."
		features={CATEGORY_FEATURES}
	/>
);

export const ComparisonAtGlance = () => (
	<Section id="at-a-glance">
		<div className="mx-auto max-w-6xl">
			<div className="max-w-2xl space-y-2">
				<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
					Side-by-side feature comparison
				</h2>
				<p className="text-base text-muted-foreground">
					How AQVEN compares with production tracing platforms, standalone
					prompt eval runners, visual builders, and agent SDKs.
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
					LangSmith, or Arize Phoenix on live customer traffic. Use AQVEN
					locally with your coding agent while building, testing, and
					batch-running the TypeScript workflow steps you ship.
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
