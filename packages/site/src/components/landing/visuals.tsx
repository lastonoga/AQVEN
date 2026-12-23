import {
	ArrowDownRight,
	AudioLines,
	Bot,
	CheckSquare,
	Coins,
	Copy,
	Database,
	FileText,
	HeartPulse,
	Image as ImageIcon,
	Monitor,
	Scissors,
	Sparkles,
	Table2,
	Video,
} from "lucide-react";
import type { ReactNode } from "react";

export const CopyIcon = Copy;

/* -------------------------------------------------------------------------- */
/*  1. Case Study 3-Act Visual Proofs — 60% -> 91% -> 30s Studio -> 98%       */
/* -------------------------------------------------------------------------- */

export const CaseAct1AgentVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-[11px] text-zinc-100 tabular-nums">
		<div className="mb-2.5 flex items-center justify-between gap-2 border-b border-zinc-800 pb-2 text-zinc-400">
			<span>Agent test runs</span>
			<span className="shrink-0 text-emerald-400">$0.00 re-checks</span>
		</div>
		<div className="space-y-1.5">
			<div className="flex items-center justify-between gap-2 rounded-md bg-[#14161d] px-2.5 py-1.5 text-zinc-400">
				<span>Run #1 &middot; One giant prompt</span>
				<span className="shrink-0">60%</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-md bg-[#14161d] px-2.5 py-1.5 text-zinc-200">
				<span>Run #12 &middot; Split typed steps</span>
				<span className="shrink-0 font-semibold text-zinc-100">91%</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-amber-200">
				<span>Runs #13&ndash;16 &middot; Prompt edits</span>
				<span className="shrink-0 font-semibold text-amber-300">91% stuck</span>
			</div>
		</div>
	</div>
);

export const CaseAct2StudioVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-[11px] text-zinc-100 tabular-nums">
		<div className="mb-2.5 flex items-center justify-between gap-2 border-b border-zinc-800 pb-2 text-zinc-400">
			<span>Studio &middot; Pair Diff</span>
			<span className="shrink-0 text-amber-300">Model blind spot</span>
		</div>
		<div className="space-y-2">
			<div className="rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-2">
				<div className="flex items-center justify-between gap-2 text-[10px]">
					<span className="font-semibold text-rose-300">
						WRONG MERGE &middot; different items
					</span>
					<span className="shrink-0 font-semibold text-rose-300">
						83% match
					</span>
				</div>
				<p className="mt-1 text-zinc-200">
					&ldquo;Sports gear rental&rdquo; &harr; &ldquo;Board game
					rental&rdquo;
				</p>
			</div>
			<div className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2">
				<div className="flex items-center justify-between gap-2 text-[10px]">
					<span className="font-semibold text-amber-300">
						MISSED &middot; real synonyms
					</span>
					<span className="shrink-0 font-semibold text-amber-300">
						76% match
					</span>
				</div>
				<p className="mt-1 text-zinc-200">
					&ldquo;Mineral spring hall&rdquo; &harr; &ldquo;Drinking water
					gallery&rdquo;
				</p>
			</div>
		</div>
	</div>
);

export const CaseAct3ModelVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-[11px] text-zinc-100 tabular-nums">
		<div className="mb-2.5 flex items-center justify-between border-b border-zinc-800 pb-2 text-zinc-400">
			<span className="inline-flex items-center gap-1.5 text-zinc-200">
				<Sparkles className="size-3 text-emerald-400" aria-hidden="true" />
				<span>7 models tested in 5s</span>
			</span>
			<span className="text-emerald-400">$0.008 total</span>
		</div>
		<div className="space-y-1.5">
			<div className="flex items-center justify-between rounded-md bg-[#14161d] px-2.5 py-1.5 text-zinc-400">
				<span>Previous default model</span>
				<span>91% ceiling</span>
			</div>
			<div className="flex items-center justify-between rounded-md bg-[#14161d] px-2.5 py-1.5 text-zinc-300">
				<span>Candidate model B</span>
				<span>94%</span>
			</div>
			<div className="flex items-center justify-between rounded-md border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1.5 text-emerald-200">
				<span className="font-semibold">Selected winner (10/10 runs)</span>
				<span className="font-semibold text-emerald-300">98% ✓</span>
			</div>
		</div>
	</div>
);

/* -------------------------------------------------------------------------- */
/*  2. BatchCostEngineMockup — Proves 50-70% Batch API cost math              */
/* -------------------------------------------------------------------------- */

export const BatchCostEngineMockup = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-5 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-4 flex items-center justify-between border-b border-zinc-800 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				10,000 multimodal items
			</span>
			<span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
				-69% spend
			</span>
		</div>

		<div className="space-y-3 text-[11px]">
			<div className="space-y-1">
				<div className="flex justify-between text-zinc-400">
					<span>One frontier mega-prompt (live 1x)</span>
					<span className="line-through">$100.00</span>
				</div>
				<div className="h-2.5 w-full rounded bg-zinc-800">
					<div className="h-full w-full rounded bg-zinc-500/75" />
				</div>
			</div>

			<div className="space-y-1">
				<div className="flex justify-between text-zinc-300">
					<span>Split typed steps + lighter models</span>
					<span>$62.00</span>
				</div>
				<div className="h-2.5 w-full rounded bg-zinc-800">
					<div className="h-full w-[62%] rounded bg-amber-400/85" />
				</div>
			</div>

			<div className="space-y-1">
				<div className="flex justify-between font-semibold text-emerald-300">
					<span>AQVEN --batch-detach + $0 cache</span>
					<span>$31.00 (-69%)</span>
				</div>
				<div className="h-2.5 w-full rounded bg-zinc-800">
					<div className="h-full w-[31%] rounded bg-emerald-400" />
				</div>
			</div>
		</div>
	</div>
);

/* -------------------------------------------------------------------------- */
/*  3. OrchestratorRecoveryMockup — Proves <50ms checkpoint self-healing      */
/* -------------------------------------------------------------------------- */

export const OrchestratorRecoveryMockup = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-5 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3.5 flex items-center justify-between border-b border-zinc-800 pb-2.5 text-[11px]">
			<span className="inline-flex items-center gap-1.5 font-semibold text-zinc-100">
				<HeartPulse className="size-3.5 text-emerald-400" aria-hidden="true" />
				<span>aqven controller</span>
			</span>
			<span className="text-emerald-400">watchdog healthy</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Stage 1 &middot; extract</span>
				<span className="text-emerald-400">1,000 / 1,000 saved ($1.80) ✓</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2">
				<span className="text-amber-200">Worker crash (&lt;50ms)</span>
				<span className="font-semibold text-emerald-400">
					Resumed Stage 2 ✓
				</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Upstream stages re-billed</span>
				<span className="text-emerald-400">$0.00</span>
			</div>
		</div>
	</div>
);

/* -------------------------------------------------------------------------- */
/*  4. StudioRepSquaresVisual — Proves 10-run flipping detection & $0 recheck */
/* -------------------------------------------------------------------------- */

const STABILITY_ROWS = [
	{
		id: "item-104",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "item-108",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "item-112",
		runs: [1, 1, 0, 1, 1, 0, 1, 1, 1, 0],
		label: "7/10 flips",
		flaky: true,
	},
	{
		id: "item-119",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "item-124",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
] as const;

export const StudioRepSquaresVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-5 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3.5 flex items-center justify-between border-b border-zinc-800 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				10 repeated runs &middot; same input
			</span>
			<span className="text-emerald-400">Saved re-check: $0.00</span>
		</div>
		<div className="space-y-2.5">
			{STABILITY_ROWS.map((row) => (
				<div key={row.id} className="flex items-center justify-between gap-3">
					<span className="w-16 shrink-0 truncate text-[11px] text-zinc-400">
						{row.id}
					</span>
					<div className="flex gap-1">
						{row.runs.map((ok, i) => (
							<span
								key={`${row.id}-${i + 1}`}
								className={
									ok
										? "size-3 rounded-[3px] bg-emerald-500/85"
										: "size-3 rounded-[3px] bg-amber-400 ring-1 ring-amber-400/40"
								}
							/>
						))}
					</div>
					<span
						className={
							row.flaky
								? "w-18 text-right text-[11px] font-semibold whitespace-nowrap text-amber-300"
								: "w-18 text-right text-[11px] whitespace-nowrap text-zinc-400"
						}
					>
						{row.label}
					</span>
				</div>
			))}
		</div>
	</div>
);

/* -------------------------------------------------------------------------- */
/*  5. CaseSmokeGateVisual — Proves any coding agent loop + spend gate        */
/* -------------------------------------------------------------------------- */

export const CaseSmokeGateVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-5 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3.5 flex items-center justify-between border-b border-zinc-800 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				Any coding agent &middot; aqven mcp
			</span>
			<span className="text-emerald-400">anti-cheat active</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span>1. Offline contract &amp; mock check</span>
				<span className="text-emerald-400">$0.00 ✓</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span>2. Single-variable agent iterations</span>
				<span className="text-zinc-200">60% &rarr; 91%</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2">
				<span className="font-semibold text-zinc-100">
					3. 7-model test after Studio check
				</span>
				<span className="font-semibold text-emerald-400">
					5s &middot; $0.008 &rarr; 98% ✓
				</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-900/60 px-3 py-2 text-zinc-300">
				<span>4. Batch ROI gate before full run</span>
				<span className="text-brand">Awaits approval &rarr;</span>
			</div>
		</div>
	</div>
);

/* -------------------------------------------------------------------------- */
/*  Compact 3-Row File Examples for /use-cases/ + Navigation Jump Card        */
/* -------------------------------------------------------------------------- */

export const CatalogCase98Mockup = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800 pb-2 text-[11px]">
			<span className="inline-flex items-center gap-1.5 font-semibold text-zinc-200">
				<Database className="size-3.5 text-brand" aria-hidden="true" />
				<span>100+ Multi-Language Sources</span>
			</span>
			<span className="text-emerald-400">60% &rarr; 98%</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Agent step loop ($0 re-checks)</span>
				<span className="text-zinc-200">60% &rarr; 91%</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
				<span className="text-zinc-100">
					7-model benchmark (5s &middot; $0.008)
				</span>
				<span className="font-semibold text-emerald-400">98% stable ✓</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Overnight catalog refresh</span>
				<span className="text-emerald-400">--batch-detach (-64%)</span>
			</div>
		</div>
	</div>
);

export const PhotoPdfFallbackVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800 pb-2 text-[11px]">
			<span className="font-semibold text-zinc-200">
				Multimodal Archive &middot; 1,240 files
			</span>
			<span className="text-emerald-400">1,237 done &middot; 3 review</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-zinc-200">
					<Video className="size-3.5 shrink-0 text-brand" />
					<span className="truncate">walkthrough-12.mp4</span>
				</span>
				<span className="shrink-0 text-emerald-400">classified ✓</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-zinc-200">
					<AudioLines className="size-3.5 shrink-0 text-brand" />
					<span className="truncate">support-call-09.wav</span>
				</span>
				<span className="shrink-0 text-emerald-400">tagged ✓</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-zinc-100">
					<ImageIcon className="size-3.5 shrink-0 text-emerald-400" />
					<span className="truncate">photo-19.jpg &middot; filtered</span>
				</span>
				<span className="shrink-0 font-semibold text-emerald-400">
					backup VLM ✓
				</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
				<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-zinc-200">
					<FileText className="size-3.5 shrink-0 text-amber-300" />
					<span className="truncate">scan-088-blurry.pdf</span>
				</span>
				<span className="shrink-0 text-amber-300">human review</span>
			</div>
		</div>
	</div>
);

export const InvoiceTableCheckVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800 pb-2 text-[11px]">
			<span className="inline-flex items-center gap-1.5 font-semibold text-zinc-200">
				<Table2 className="size-3.5 text-brand" aria-hidden="true" />
				<span>price-schedule-2026.pdf &middot; 28 rows</span>
			</span>
			<span className="text-emerald-400">Checks 3/3 ✓</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Line-item ID completeness</span>
				<span className="font-semibold text-emerald-400">
					28 / 28 (0 drops)
				</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">10-run header stability</span>
				<span className="text-emerald-400">10 / 10 identical ✓</span>
			</div>
		</div>
	</div>
);

export const MegaPromptSplitVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100 tabular-nums">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800 pb-2 text-[11px]">
			<span className="inline-flex items-center gap-1.5 font-semibold text-zinc-200">
				<Scissors className="size-3.5 text-brand" aria-hidden="true" />
				<span>4,000-word mega-prompt &rarr; 3 steps</span>
			</span>
			<span className="text-emerald-400">-70% / item</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2 text-zinc-400">
				<span>Before: 1 frontier call (live 1x)</span>
				<span className="line-through">$0.0480 &middot; 82%</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
				<span className="text-zinc-100">After: 3 typed steps + Batch API</span>
				<span className="font-semibold text-emerald-400">
					$0.0144 &middot; 98% ✓
				</span>
			</div>
		</div>
	</div>
);

export const FeaturesSystemMapMockup = ({
	items,
}: {
	items: ReadonlyArray<{
		readonly id: string;
		readonly num: string;
		readonly title: string;
		readonly summary: string;
		readonly icon: ReactNode;
	}>;
}) => (
	<div className="w-full overflow-hidden rounded-2xl border border-border bg-card shadow-2xs">
		<div className="flex items-center justify-between border-b border-border bg-muted/40 px-5 py-3 font-mono text-xs text-muted-foreground">
			<span>5 Connected Capabilities</span>
			<span>Jump to section</span>
		</div>
		<ol className="divide-y divide-border">
			{items.map((item) => (
				<li key={item.id}>
					<a
						href={`#${item.id}`}
						className="group flex items-center justify-between gap-3 px-5 py-3.5 text-sm transition-colors hover:bg-muted/60"
					>
						<span className="flex min-w-0 items-start gap-3">
							<span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background-subtle text-brand">
								{item.icon}
							</span>
							<span className="min-w-0 space-y-0.5 text-left">
								<span className="block font-medium text-foreground transition-colors group-hover:text-brand">
									<span className="mr-2 font-mono text-xs text-muted-foreground">
										{item.num}
									</span>
									{item.title}
								</span>
								<span className="block text-xs leading-snug text-muted-foreground">
									{item.summary}
								</span>
							</span>
						</span>
						<ArrowDownRight
							className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:translate-y-0.5 group-hover:text-brand"
							aria-hidden="true"
						/>
					</a>
				</li>
			))}
		</ol>
	</div>
);

export const FEATURE_PILLAR_ICONS = {
	agent: <Bot className="size-4" aria-hidden="true" />,
	testing: <CheckSquare className="size-4" aria-hidden="true" />,
	studio: <Monitor className="size-4" aria-hidden="true" />,
	orchestrator: <HeartPulse className="size-4" aria-hidden="true" />,
	batch: <Coins className="size-4" aria-hidden="true" />,
} as const;
