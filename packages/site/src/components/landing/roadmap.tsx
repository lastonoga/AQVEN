import { Changelog1, type Changelog1Entry } from "@/components/changelog1";
import { REPO } from "@/components/landing/site-nav";
import { RoadmapCompareVisual } from "@/components/landing/visuals";
import { cn } from "cn";
import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";

const DISCUSSIONS_URL = `${REPO}/discussions`;

const HORIZONS_PREVIEW = [
	{ id: "now", label: "Now", note: "In progress today.", active: true },
	{
		id: "next",
		label: "Next",
		note: "Queued next, no fake dates.",
		active: false,
	},
	{
		id: "later",
		label: "Later",
		note: "Direction, shaped by feedback.",
		active: false,
	},
] as const;

const ROADMAP_ENTRIES: readonly Changelog1Entry[] = [
	{
		id: "now",
		version: "Now",
		date: "Shipped & active today",
		active: true,
		title:
			"Connected production workflows, 50%-off batch mode, human review queues, and multi-provider fallbacks",
		description:
			"Connecting tested TypeScript steps end-to-end with up to 50%-cheaper provider batch waves, browser review queues for edge cases, checkpoint restarts, and any Vercel AI SDK model.",
		items: [
			"Multi-stage workflows that inherit every step's data checks, metric summaries, and saved-checkpoint restarts without re-paying for completed stages.",
			"Detached background batch execution across official provider Batch APIs (OpenAI, Anthropic, Google Gemini, OpenRouter) with automatic bad-file isolation and live batch tracking in local Studio.",
			"Human review pauses for rare borderline items managed from Studio's browser workbench, notification center, CLI, or REST API.",
			"Provider-agnostic Vercel AI SDK model arrays, multi-provider backup chains for text, PDFs, and images, and adaptive request concurrency.",
			"Pre-wired MCP tools, six coding-agent skills, and machine-readable /llms.txt documentation.",
		],
		media: <RoadmapCompareVisual />,
	},
	{
		id: "next",
		version: "Next",
		date: "Queued next",
		title: "Model cost cascading, prompt cache tracking, and CI budget gates",
		description:
			"Lowering everyday token spend automatically and catching regressions inside pull requests.",
		items: [
			"Cost-aware model cascading: run a fast, inexpensive model first and route only uncertain items to a larger reasoning model.",
			"Prompt prefix-cache diagnostics and cached-token savings breakdowns inside local Studio.",
			"Pull-request regression gates in CI with clear pass/fail score and cost summaries.",
		],
	},
	{
		id: "later",
		version: "Later",
		date: "Shaped by feedback",
		title: "Production edge-case imports and git-native team benchmarks",
		description:
			"Turning real production mistakes into repeatable local test examples without requiring a hosted vendor cloud.",
		items: [
			"One-command import of real production failure examples into local test datasets.",
			"Expanded visual, document, and tabular comparison helpers out of the box.",
			"Git-native workflows for sharing approved reference sets and review decisions across an engineering team.",
		],
		button: {
			url: DISCUSSIONS_URL,
			text: "Propose a priority on GitHub Discussions",
		},
	},
];

const Section = ({
	id,
	className,
	children,
}: { id?: string; className?: string; children: ReactNode }) => (
	<section id={id} className={cn("scroll-mt-20 py-16 lg:py-24", className)}>
		<div className="container mx-auto px-6">{children}</div>
	</section>
);

const HorizonPreview = () => (
	<div className="w-full overflow-hidden rounded-xl border border-border bg-card">
		<ol className="divide-y divide-border">
			{HORIZONS_PREVIEW.map((horizon) => (
				<li key={horizon.id}>
					<a
						href={`#${horizon.id}`}
						className={cn(
							"flex items-center justify-between gap-6 px-6 py-4 transition-colors hover:bg-muted/60",
							horizon.active ? "bg-brand-soft/45" : "",
						)}
					>
						<span
							className={cn(
								"inline-flex items-center gap-2 font-mono text-sm font-semibold",
								horizon.active ? "text-brand" : "text-foreground",
							)}
						>
							{horizon.active && (
								<span
									className="size-1.5 rounded-full bg-brand"
									aria-hidden="true"
								/>
							)}
							{horizon.label}
						</span>
						<span className="text-right text-sm text-muted-foreground">
							{horizon.note}
						</span>
					</a>
				</li>
			))}
		</ol>
	</div>
);

export const roadmapHeroVisual = <HorizonPreview />;

export const RoadmapHorizons = () => (
	<Changelog1
		id="horizons"
		title="Now, next, and later."
		description="Plain priorities without fake dates."
		entries={ROADMAP_ENTRIES}
	/>
);

export const RoadmapFeedback = () => (
	<Section id="feedback" className="bg-background-subtle">
		<div className="mx-auto flex max-w-3xl items-start gap-3 rounded-xl border border-border bg-card px-6 py-5">
			<CircleAlert
				className="mt-1 size-4 shrink-0 text-brand"
				aria-hidden="true"
			/>
			<div className="flex flex-col gap-1.5">
				<h2 className="text-lg font-semibold tracking-tight">
					Priorities follow real usage.
				</h2>
				<p className="text-sm leading-relaxed text-muted-foreground">
					Tell us what broke in your AI workflow or which feature would save you
					the most time on{" "}
					<a
						href={DISCUSSIONS_URL}
						className="whitespace-nowrap font-medium text-foreground underline underline-offset-4 hover:text-brand"
						rel="noopener"
					>
						GitHub Discussions
					</a>
					.
				</p>
			</div>
		</div>
	</Section>
);
