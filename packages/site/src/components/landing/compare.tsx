import { Feature43, type Feature43Item } from "@/components/feature43";
import {
	ALL_FEATURES,
	ALL_PRODUCTS,
	CompareMatrix,
	MatrixLegend,
} from "@/components/landing/compare-matrix";
import { cn } from "cn";
import { Bot, CircleAlert, ShieldCheck, SlidersHorizontal } from "lucide-react";
import type { ReactNode } from "react";

const ROLE_FEATURES: readonly Feature43Item[] = [
	{
		eyebrow: "You",
		heading: "Decide what counts as good enough.",
		description:
			"Inspect real prompts, diffs, costs, and flaky items locally in Studio, then approve benchmarks and unlock full runs.",
		secondary:
			"With separate trace viewers and eval scripts, you still manually glue tests and rewrite code for production.",
		icon: (
			<SlidersHorizontal
				className="size-5 text-foreground"
				aria-hidden="true"
			/>
		),
	},
	{
		eyebrow: "Coding Agent",
		heading: "Edit the real workflow and prove it.",
		description:
			"Clean TypeScript files, free offline validation, mock tests, and bounded MCP trace tools so Claude Code or Codex iterates safely.",
		secondary:
			"Other platforms let an agent read traces, while the workflow itself lives somewhere else.",
		icon: <Bot className="size-5 text-brand" aria-hidden="true" />,
	},
	{
		eyebrow: "AQVEN",
		heading: "Enforce rules and ship on VoltAgent.",
		description:
			"Blocks invalid IDs and skipped items, measures repeated-run stability, and snaps proven steps straight into production.",
		secondary:
			"Detached eval runners score prompts in isolation and leave production plumbing to you.",
		icon: (
			<ShieldCheck className="size-5 text-emerald-400" aria-hidden="true" />
		),
	},
];

const NOT_FOR: readonly string[] = [
	"You only want passive tracing on an app already running in production: a hosted tracing tool fits better.",
	"You need a managed cloud dashboard for a large team today: AQVEN Studio runs locally on your machine.",
	"You want a no-code drag-and-drop canvas instead of TypeScript files in git.",
];

type Lens = {
	readonly tool: string;
	readonly answers: string;
	readonly strong: boolean;
};

const LENSES: readonly Lens[] = [
	{
		tool: "Traces",
		answers: "What did my app do in production?",
		strong: false,
	},
	{ tool: "Evals", answers: "What score did this prompt get?", strong: false },
	{
		tool: "AQVEN",
		answers: "Does every step hold up, and can I ship this exact code?",
		strong: true,
	},
];

const CompareLenses = () => (
	<div className="w-full overflow-hidden rounded-xl border border-border bg-card">
		<ol className="divide-y divide-border">
			{LENSES.map((lens) => (
				<li
					key={lens.tool}
					className={cn(
						"flex items-center justify-between gap-6 px-6 py-5",
						lens.strong ? "bg-brand-soft/45" : "",
					)}
				>
					<span
						className={cn(
							"font-mono text-sm",
							lens.strong
								? "font-semibold text-brand"
								: "text-muted-foreground",
						)}
					>
						{lens.tool}
					</span>
					<span
						className={cn(
							"text-right text-sm lg:text-base",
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

export const ComparisonAtGlance = () => (
	<Section id="at-a-glance">
		<div className="mx-auto max-w-6xl">
			<div className="max-w-2xl space-y-2">
				<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl">
					What each tool actually gives you.
				</h2>
				<p className="text-base text-muted-foreground">
					Tracing tools watch production. Eval libraries score prompts. AQVEN
					tests the actual TypeScript workflow steps you ship.
				</p>
			</div>
			<div className="mt-10 flex flex-col gap-4">
				<CompareMatrix
					products={ALL_PRODUCTS}
					features={ALL_FEATURES}
					caption="AQVEN compared with tracing platforms, eval libraries, visual builders, and agent frameworks"
				/>
				<MatrixLegend />
			</div>
		</div>
	</Section>
);

export const WhoDoesWhat = () => (
	<Feature43
		id="roles"
		className="bg-background-subtle"
		title="Your agent runs the tests. You decide. AQVEN ships the same code."
		description="The difference is not another dashboard. It is testing the real workflow steps before they reach customers."
		features={ROLE_FEATURES}
	/>
);

export const UseTogether = () => (
	<Section id="together">
		<div className="mx-auto grid max-w-6xl items-start gap-10 lg:grid-cols-2">
			<div className="flex flex-col gap-3">
				<h2 className="text-3xl font-semibold tracking-tight text-balance">
					Use them together.
				</h2>
				<p className="text-base leading-relaxed text-muted-foreground">
					Keep your favorite production monitoring tool if you already run one.
					Use AQVEN locally while building and hardening each AI step, so you
					ship reliable VoltAgent workflows from day one.
				</p>
			</div>
			<div className="flex items-start gap-3 rounded-xl border border-border bg-card px-6 py-5">
				<CircleAlert
					className="mt-1 size-4 shrink-0 text-brand"
					aria-hidden="true"
				/>
				<div className="flex flex-col gap-3">
					<h3 className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
						When AQVEN is not the right tool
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
