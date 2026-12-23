import { Changelog1, type Changelog1Entry } from "@/components/changelog1";
import { REPO } from "@/components/landing/site-nav";
import { cn } from "cn";
import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";

const DISCUSSIONS_URL = `${REPO}/discussions`;

const HORIZONS_PREVIEW = [
	{
		id: "now",
		label: "Beta v0.4.6",
		note: "Live and shipped today.",
		active: true,
	},
	{
		id: "next",
		label: "Next",
		note: "Queued next, zero fake dates.",
		active: false,
	},
	{
		id: "later",
		label: "Later",
		note: "Direction shaped by feedback.",
		active: false,
	},
] as const;

const ROADMAP_ENTRIES: readonly Changelog1Entry[] = [
	{
		id: "now",
		version: "Beta v0.4",
		date: "Shipped & live today",
		active: true,
		title:
			"Self-healing orchestrator, universal coding-agent harness, Visual Studio launch controls, and 50–70% Batch API engine",
		description:
			"Everything needed for an AI coding agent and an engineer to push multi-step TypeScript workflows from a rough draft to 98% stability and run them reliably at scale.",
		items: [
			"Self-healing local control plane (aqven controller) with isolated worker pods, <50ms crash detection, SQLite stage checkpoint recovery, laptop sleep guard, central LlmBroker rate-limit governance, and zero-restart hot reload.",
			"Detached 24-hour provider Batch API engine (--batch-detach) with transactional outbox, batch-to-batch provider failover, SHA-256 multimodal staging (video, audio, images, PDFs), bad-file quarantine, and $0.00 prior-wave cache hydration.",
			"Visual Studio operational control room on localhost: side-by-side run diffs, inline media previews, live Sync versus Batch ROI calculator, human review queue for the rare 2% edge cases, and streaming ZIP + media exports.",
			"Universal AI coding-agent harness: bounded MCP server, CLI, /llms.txt, and six anti-cheat engineering skills pre-wired for OpenCode, Claude Code, Cursor, Codex, and custom agents.",
		],
	},
	{
		id: "next",
		version: "Next",
		date: "Queued next",
		title:
			"Automatic model cost cascading, prompt prefix-cache analytics, and CI budget gates",
		description:
			"Cutting everyday live token spend further and catching workflow regressions automatically inside pull requests.",
		items: [
			"Cost-aware model cascading: route clear records through a fast lightweight model first and escalate only uncertain items to a frontier reasoning model.",
			"Prompt prefix-cache diagnostics and cached-token savings breakdowns inside Visual Studio.",
			"Pull-request regression gates in CI with pass/fail stability and dollar-cost summaries.",
		],
	},
	{
		id: "later",
		version: "Later",
		date: "Shaped by feedback",
		title:
			"One-command failure dataset imports and git-native team review bundles",
		description:
			"Turning rare production mistakes into permanent local regression tests without requiring a hosted vendor cloud.",
		items: [
			"One-command import of real production edge-case items straight into local benchmark datasets.",
			"Expanded multimodal comparison matchers for audio, video timestamps, and dense financial tables out of the box.",
			"Git-native workflows for sharing approved Golden sets and human review decisions across an engineering team.",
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
	<div className="w-full overflow-hidden rounded-2xl border border-border bg-card shadow-2xs">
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
		title="Shipped in Beta, next, and later."
		description="Plain engineering priorities without fake dates."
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
					Tell us what broke in your AI workflow or which capability would save
					your team the most time on{" "}
					<a
						href={DISCUSSIONS_URL}
						className="font-medium whitespace-nowrap text-foreground underline underline-offset-4 hover:text-brand"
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
