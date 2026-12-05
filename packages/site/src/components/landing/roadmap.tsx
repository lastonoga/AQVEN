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
		date: "In progress today",
		active: true,
		title: "Public SDK, Studio polish, and agent-ready workflows",
		description:
			"Hardening the local developer experience so both humans and coding agents can build and prove steps cleanly.",
		items: [
			"Public TypeScript SDK packaging, clean docs site, and agent-ready /llms.txt.",
			"Polishing AQVEN Studio UI for workflow graphs, run diffs, and repeated-run stability views.",
			"Hardening MCP trace tools and coding-agent skills for Claude Code, Cursor, and Codex.",
			"Expanding cross-domain playbooks: triage, auditing, extraction, and multimodal pipelines.",
		],
		media: <RoadmapCompareVisual />,
	},
	{
		id: "next",
		version: "Next",
		date: "Queued next",
		title: "Zero-glue pipelines, model cascading, and CI gates",
		description:
			"Removing the remaining boilerplate between single proven steps, multi-step pipelines, and automated pull-request checks.",
		items: [
			"Zero-glue pipeline assembly (andProbe / composeProbes) that auto-inherits every sub-step's checks and metrics.",
			"Cost-aware model cascading (andCascade): run a fast cheap model first and escalate only hard items to a reasoning model.",
			"Automatic prompt prefix cache optimization and cached-token cost tracking in Studio.",
			"Declarative CI regression gates (platform gate) with PR pass/fail budget summaries.",
		],
	},
	{
		id: "later",
		version: "Later",
		date: "Shaped by feedback",
		title: "Production feedback loops and git-native team benchmarks",
		description:
			"Closing the loop from live production edge cases back into local benchmarks without forcing cloud lock-in.",
		items: [
			"Production trace sampling (dataset import-traces) to turn live edge cases into new local test benchmarks.",
			"Expanded multimodal matchers and provider adapters out of the box.",
			"Git-native team workflows for sharing approved benchmarks and review verdicts without cloud lock-in.",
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
