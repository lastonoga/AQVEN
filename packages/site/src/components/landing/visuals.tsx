import {
	AlertTriangle,
	Check,
	Copy,
	Image as ImageIcon,
	Play,
	RotateCcw,
	Sparkles,
	Terminal,
	X,
} from "lucide-react";

/** 1. Before vs After visual terminal/check cards */
export const BeforeTerminalVisual = () => (
	<div className="rounded-lg border border-destructive/25 bg-background p-4 font-mono text-xs leading-relaxed">
		<div className="mb-2.5 flex items-center justify-between border-b border-border pb-2 text-[11px] text-muted-foreground">
			<span>production-run.log</span>
			<span className="rounded bg-destructive/15 px-1.5 py-0.5 text-destructive">
				silent failure
			</span>
		</div>
		<div className="space-y-1.5">
			<div className="flex items-center justify-between">
				<span className="text-muted-foreground">Input records</span>
				<span>40</span>
			</div>
			<div className="flex items-center justify-between text-amber-600 dark:text-amber-400">
				<span>Output records</span>
				<span className="inline-flex items-center gap-1">
					<AlertTriangle className="size-3" /> 37 (3 skipped)
				</span>
			</div>
			<div className="flex items-center justify-between text-destructive">
				<span>record.id = &ldquo;inv-994&rdquo;</span>
				<span className="inline-flex items-center gap-1">
					<X className="size-3" /> not in input
				</span>
			</div>
			<div className="flex items-center justify-between text-destructive">
				<span>Run 2 vs Run 1</span>
				<span>6 answers flipped</span>
			</div>
		</div>
	</div>
);

export const AfterAqvenVisual = () => (
	<div className="rounded-lg border border-emerald-500/30 bg-background p-4 font-mono text-xs leading-relaxed">
		<div className="mb-2.5 flex items-center justify-between border-b border-border pb-2 text-[11px] text-muted-foreground">
			<span>aqven studio · v4</span>
			<span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-400">
				verified
			</span>
		</div>
		<div className="space-y-1.5">
			<div className="flex items-center justify-between">
				<span className="text-muted-foreground">Saved re-check</span>
				<span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
					<Check className="size-3" /> 0 API calls ($0.00)
				</span>
			</div>
			<div className="flex items-center justify-between">
				<span className="text-muted-foreground">Rows covered</span>
				<span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
					<Check className="size-3" /> 40 / 40 items
				</span>
			</div>
			<div className="flex items-center justify-between">
				<span className="text-muted-foreground">Input ID match</span>
				<span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
					<Check className="size-3" /> 0 made-up IDs
				</span>
			</div>
			<div className="flex items-center justify-between">
				<span className="text-muted-foreground">10 repeated runs</span>
				<span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
					<Check className="size-3" /> 10 / 10 consistent
				</span>
			</div>
		</div>
	</div>
);

/** 2. Four compact mini-widgets for the 4-step How It Works stepper */
export const StepSplitVisual = () => (
	<div className="flex items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 py-4 font-mono text-[11px]">
		<span className="rounded border border-border bg-muted px-2 py-1 text-muted-foreground">
			TS code
		</span>
		<span className="text-muted-foreground">&rarr;</span>
		<span className="rounded border border-foreground/25 bg-card px-2 py-1 font-semibold">
			AI Step 1
		</span>
		<span className="text-muted-foreground">&rarr;</span>
		<span className="rounded border border-foreground/25 bg-card px-2 py-1 font-semibold">
			AI Step 2
		</span>
	</div>
);

export const StepAgentVisual = () => (
	<div className="flex flex-col gap-1.5 rounded-lg border border-border bg-background px-3 py-3 font-mono text-[11px]">
		<div className="flex items-center gap-1.5 text-muted-foreground">
			<Terminal className="size-3 shrink-0" />
			<span className="truncate">Claude Code · 1 edit</span>
		</div>
		<div className="flex flex-wrap gap-1.5">
			<span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-400">
				validate ✓
			</span>
			<span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-400">
				mock ✓
			</span>
			<span className="rounded bg-muted px-1.5 py-0.5 text-foreground">
				--smoke 3
			</span>
		</div>
	</div>
);

export const StepInspectVisual = () => (
	<div className="flex flex-col gap-1.5 rounded-lg border border-border bg-background px-3 py-3 font-mono text-[11px]">
		<div className="flex items-center justify-between text-muted-foreground">
			<span>v1 &rarr; v2 diff</span>
			<span className="text-emerald-700 dark:text-emerald-400">
				10 / 10 matched
			</span>
		</div>
		<div className="flex items-center justify-between">
			<span className="text-muted-foreground">cost / run</span>
			<span className="text-foreground">$0.012 (-$0.02)</span>
		</div>
	</div>
);

export const StepShipVisual = () => (
	<div className="flex items-center justify-center gap-1.5 rounded-lg border border-emerald-500/30 bg-background px-3 py-4 font-mono text-[11px]">
		<span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-400">
			Step 1 ✓
		</span>
		<span className="text-muted-foreground">+</span>
		<span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-400">
			Step 2 ✓
		</span>
		<span className="text-muted-foreground">&rarr;</span>
		<span className="rounded bg-foreground px-2 py-0.5 font-semibold text-background">
			Prod
		</span>
	</div>
);

/** 3. Four Bento Studio UI micro-visuals (75% visual, 25% text) */
export const StudioValidationVisual = () => (
	<div className="rounded-lg border border-border bg-background p-4 font-mono text-xs">
		<div className="mb-3 flex items-center justify-between text-[11px] text-muted-foreground">
			<span>$ aqven probe validate triage</span>
			<span className="text-emerald-700 dark:text-emerald-400">
				0 LLM calls · $0.00
			</span>
		</div>
		<div className="flex flex-wrap gap-2">
			{[
				{ label: "prompt vars", ok: true },
				{ label: "strict schema", ok: true },
				{ label: "allowed IDs", ok: true },
				{ label: "workflow graph", ok: true },
				{ label: "embedder wired", ok: true },
			].map((pill) => (
				<span
					key={pill.label}
					className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-700 dark:text-emerald-400"
				>
					<Check className="size-3" /> {pill.label}
				</span>
			))}
		</div>
	</div>
);

export const StudioTraceResumeVisual = () => (
	<div className="rounded-lg border border-border bg-background p-4 font-mono text-xs">
		<div className="space-y-2">
			<div className="flex items-center justify-between rounded border border-border bg-muted/40 px-2.5 py-1.5">
				<span className="inline-flex items-center gap-1.5">
					<Check className="size-3 text-emerald-600" /> 1. extract-batches
				</span>
				<span className="text-[11px] text-muted-foreground">1.2s · $0.009</span>
			</div>
			<div className="flex items-center justify-between rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5">
				<span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
					<RotateCcw className="size-3" /> 2. review #1 &rarr; repaired
				</span>
				<span className="text-[11px] text-muted-foreground">0.8s · $0.004</span>
			</div>
			<div className="flex items-center justify-between gap-2 pt-1">
				<span className="truncate text-[11px] text-muted-foreground">
					Prompt + reply saved
				</span>
				<span className="inline-flex shrink-0 items-center gap-1 rounded bg-foreground px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-background">
					<Play className="size-2.5 shrink-0" /> Resume step 2
				</span>
			</div>
		</div>
	</div>
);

const STABILITY_ROWS = [
	{
		id: "ticket-104",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "ticket-108",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "ticket-112",
		runs: [1, 1, 0, 1, 1, 0, 1, 1, 1, 0],
		label: "7/10 flaky",
		flaky: true,
	},
	{
		id: "ticket-119",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "ticket-124",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
	{
		id: "ticket-131",
		runs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
		label: "10/10",
		flaky: false,
	},
] as const;

export const StudioRepSquaresVisual = () => (
	<div className="rounded-lg border border-border bg-background p-4 font-mono text-xs">
		<div className="mb-3 grid grid-cols-3 gap-2 border-b border-border pb-3 text-[11px]">
			<div>
				<div className="text-muted-foreground">Consistent</div>
				<div className="mt-0.5 text-sm font-semibold text-foreground">
					5 of 6
				</div>
			</div>
			<div>
				<div className="text-muted-foreground">Flipping items</div>
				<div className="mt-0.5 text-sm font-semibold text-amber-600 dark:text-amber-400">
					1 of 6
				</div>
			</div>
			<div>
				<div className="text-muted-foreground">API errors</div>
				<div className="mt-0.5 text-sm font-semibold text-emerald-700 dark:text-emerald-400">
					0
				</div>
			</div>
		</div>
		<div className="mb-2.5 flex items-center justify-between text-[11px] text-muted-foreground">
			<span>10 identical runs · same input</span>
			<span className="text-amber-600 dark:text-amber-400">
				click flaky row to inspect
			</span>
		</div>
		<div className="space-y-2">
			{STABILITY_ROWS.map((row) => (
				<div key={row.id} className="flex items-center justify-between gap-3">
					<span className="w-20 shrink-0 truncate text-[11px] text-muted-foreground">
						{row.id}
					</span>
					<div className="flex gap-1">
						{row.runs.map((ok, i) => (
							<span
								key={`${row.id}-${i + 1}`}
								className={
									ok
										? "size-3 rounded-[3px] bg-emerald-500/80"
										: "size-3 rounded-[3px] bg-amber-500/85 ring-1 ring-amber-500/40"
								}
							/>
						))}
					</div>
					<span
						className={
							row.flaky
								? "w-20 text-right text-[11px] font-medium whitespace-nowrap text-amber-600 dark:text-amber-400"
								: "w-20 text-right text-[11px] whitespace-nowrap text-muted-foreground"
						}
					>
						{row.label}
					</span>
				</div>
			))}
		</div>
	</div>
);

export const StudioAnyDataVisual = () => (
	<div className="rounded-lg border border-border bg-background p-4 font-mono text-xs">
		<div className="mb-3 flex flex-wrap gap-1.5">
			{["Text", "JSON", "PDFs", "Images", "Custom"].map((mod) => (
				<span
					key={mod}
					className="rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] text-foreground"
				>
					{mod}
				</span>
			))}
		</div>
		<div className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-[11px]">
			<span className="inline-flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
				<ImageIcon className="size-3.5 shrink-0 text-foreground" />
				<span className="truncate">photo_a &harr; photo_b</span>
			</span>
			<span className="shrink-0 font-semibold whitespace-nowrap text-emerald-700 dark:text-emerald-400">
				0.94 ✓
			</span>
		</div>
		<div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
			<span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
				<Sparkles className="size-3" /> VoltAgent
			</span>
			<span className="truncate text-right">Override any rule</span>
		</div>
	</div>
);

/** 4. Escalation Ladder mini-visual for /use-cases/ */
export const EscalationLadderVisual = () => (
	<div className="rounded-lg border border-border bg-background p-4 font-mono text-xs">
		<div className="space-y-1.5">
			{[
				{
					lvl: "1",
					name: "Single LLM call",
					tag: "start here",
					active: true,
				},
				{
					lvl: "2",
					name: "+ Parallel batching",
					tag: "long inputs",
					active: false,
				},
				{
					lvl: "3",
					name: "+ Vector / custom merge",
					tag: "duplicates",
					active: false,
				},
				{
					lvl: "4",
					name: "+ Review loop / 2nd model",
					tag: "hard edge cases",
					active: false,
				},
			].map((step) => (
				<div
					key={step.lvl}
					className={
						step.active
							? "flex items-center justify-between rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5"
							: "flex items-center justify-between rounded border border-border bg-muted/30 px-2.5 py-1.5 text-muted-foreground"
					}
				>
					<span>
						L{step.lvl} · {step.name}
					</span>
					<span className="text-[11px]">{step.tag}</span>
				</div>
			))}
		</div>
	</div>
);

/** 5. Snap proven steps together visual for /use-cases/ */
export const SnapPipelineVisual = () => (
	<div className="rounded-lg border border-border bg-background p-4 font-mono text-xs">
		<div className="flex flex-col gap-2">
			<div className="flex items-center justify-between rounded border border-emerald-500/30 bg-emerald-500/5 px-3 py-1.5">
				<span>Step 1 · Extract</span>
				<span className="text-[11px] text-emerald-700 dark:text-emerald-400">
					proven ✓
				</span>
			</div>
			<div className="pl-4 text-[11px] text-muted-foreground">
				&darr; typed output
			</div>
			<div className="flex items-center justify-between rounded border border-emerald-500/30 bg-emerald-500/5 px-3 py-1.5">
				<span>Step 2 · Clean &amp; Verify</span>
				<span className="text-[11px] text-emerald-700 dark:text-emerald-400">
					proven ✓
				</span>
			</div>
			<div className="pl-4 text-[11px] text-muted-foreground">
				&darr; chained into 1 workflow
			</div>
			<div className="flex items-center justify-between rounded bg-foreground px-3 py-1.5 font-medium text-background">
				<span>Production pipeline</span>
				<span className="text-[11px]">checks + traces active</span>
			</div>
		</div>
	</div>
);

export const CopyIcon = Copy;

/** 6. Focused Dark-Mode AQVEN Studio Schematics for Narrow Landing Slots (1:1 readable at 420–540px) */
export const ProcessSplitGraphVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3.5 flex items-center justify-between border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="text-zinc-300">Workflow · support.triage</span>
			<span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
				<Check className="size-3" /> Setup valid &middot; $0.00
			</span>
		</div>

		<div className="space-y-2">
			<div className="rounded-lg border border-zinc-700/80 bg-[#14161d] p-3">
				<div className="flex items-center justify-between">
					<span className="font-semibold text-zinc-100">
						1. classify-tickets
					</span>
					<span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300">
						AI step
					</span>
				</div>
				<div className="mt-1.5 flex flex-wrap gap-1.5 text-[10px] text-zinc-400">
					<span className="rounded border border-zinc-800 bg-zinc-900/90 px-1.5 py-0.5">
						input IDs locked
					</span>
					<span className="rounded border border-zinc-800 bg-zinc-900/90 px-1.5 py-0.5">
						all rows required
					</span>
				</div>
			</div>

			<div className="flex justify-center text-[11px] text-zinc-500">
				&darr;
			</div>

			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-3">
				<div className="flex items-center justify-between">
					<span className="font-semibold text-zinc-100">
						2. group-incidents
					</span>
					<span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
						TypeScript step
					</span>
				</div>
				<div className="mt-1 text-[11px] text-zinc-400">
					groups related tickets without dropping source IDs
				</div>
			</div>
		</div>

		<div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/90 pt-2.5 text-[11px]">
			<span className="inline-flex items-center gap-1 text-emerald-400">
				<Check className="size-3" /> ticket-id-conservation
			</span>
			<span className="inline-flex items-center gap-1 text-emerald-400">
				<Check className="size-3" /> nonempty-clusters
			</span>
		</div>
	</div>
);

export const ProcessMissingDiffVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				Missing from run{" "}
				<span className="ml-1 rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300">
					2
				</span>
			</span>
			<span className="text-zinc-400">
				Checks <span className="text-emerald-400">2/2 ✓</span>
			</span>
		</div>

		<div className="space-y-2">
			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-2.5">
				<div className="flex items-center justify-between text-[11px]">
					<span className="font-semibold text-zinc-100">tkt-105</span>
					<span className="text-zinc-400">
						incidentGroup &middot; normalized
					</span>
				</div>
				<div className="mt-1 text-[11px]">
					<span className="text-zinc-400">csv-import-timeout &harr; </span>
					<span className="font-semibold text-amber-400">
						gateway-request-limit
					</span>
				</div>
				<div className="mt-1.5 flex items-center gap-2 text-[10px]">
					<div className="h-1.5 flex-1 rounded-full bg-zinc-800">
						<div className="h-1.5 w-1 rounded-full bg-rose-500" />
					</div>
					<span className="text-rose-400">0.000 &lt; 1.00</span>
				</div>
			</div>

			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-2.5">
				<div className="flex items-center justify-between text-[11px]">
					<span className="font-semibold text-zinc-100">tkt-106</span>
					<span className="text-zinc-400">priority &middot; exact</span>
				</div>
				<div className="mt-1 text-[11px]">
					<span className="text-zinc-400">low &harr; </span>
					<span className="font-semibold text-amber-400">normal</span>
				</div>
				<div className="mt-1.5 flex items-center gap-2 text-[10px]">
					<div className="h-1.5 flex-1 rounded-full bg-zinc-800">
						<div className="h-1.5 w-1 rounded-full bg-rose-500" />
					</div>
					<span className="text-rose-400">0.000 &lt; 1.00</span>
				</div>
			</div>
		</div>

		<div className="mt-3 flex items-center justify-between rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px]">
			<span className="text-zinc-300">After 1 rule edit ($0 re-check):</span>
			<span className="font-semibold text-emerald-400">
				8/10 &rarr; 10/10 matched
			</span>
		</div>
	</div>
);

export const ProcessPromptTraceVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="inline-flex items-center gap-1.5 font-semibold">
				<span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-emerald-400">
					OK
				</span>
				Attempt #1
			</span>
			<span className="text-zinc-400">deepinfra/fp8 &middot; $0.0042</span>
		</div>

		<div className="space-y-2 text-[11px]">
			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-2.5">
				<div className="mb-1 flex items-center justify-between text-[10px] text-zinc-400">
					<span>Message 2 &middot; user (rendered prompt)</span>
					<span>1,896 tok</span>
				</div>
				<div className="space-y-0.5 text-zinc-300">
					<div>Enums: priority (urgent | normal | low)</div>
					<div className="text-violet-300">
						Allowed itemId: tkt-101 .. tkt-110
					</div>
				</div>
			</div>

			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-2.5">
				<div className="mb-1 flex items-center justify-between text-[10px] text-zinc-400">
					<span>Message 3 &middot; structured output</span>
					<span>644 tok</span>
				</div>
				<div className="text-emerald-300">
					&#123; &quot;itemId&quot;: &quot;tkt-101&quot;, &quot;priority&quot;:
					&quot;urgent&quot;, &quot;incidentGroup&quot;:
					&quot;stripe-webhook-502&quot; &#125;
				</div>
			</div>
		</div>
	</div>
);

export const ProcessShipPipelineVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 grid grid-cols-3 gap-2 border-b border-zinc-800/90 pb-3 text-[11px]">
			<div>
				<div className="text-zinc-400">Clean items</div>
				<div className="mt-0.5 text-sm font-semibold text-emerald-400">
					97 / 100
				</div>
			</div>
			<div>
				<div className="text-zinc-400">Human review</div>
				<div className="mt-0.5 text-sm font-semibold text-amber-300">
					3 paused
				</div>
			</div>
			<div>
				<div className="text-zinc-400">Checkpoints</div>
				<div className="mt-0.5 text-sm font-semibold text-emerald-400">
					saved ✓
				</div>
			</div>
		</div>

		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="truncate">Stage 1 · extract-orders</span>
				<span className="shrink-0 text-emerald-400">100 / 100 saved ✓</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="truncate">Stage 2 · verify-totals</span>
				<span className="shrink-0 text-amber-300">3 paused for review</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-violet-500/35 bg-violet-500/15 px-3 py-2 font-semibold text-violet-200">
				<span>Approve 3 items in browser</span>
				<span className="shrink-0">Resume Stage 2 &rarr;</span>
			</div>
		</div>
	</div>
);

export const BatchWaveSavingsVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="text-zinc-200">
				Provider Batch Mode (--batch-detach)
			</span>
			<span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
				up to 50% off
			</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-400">Live synchronous rate</span>
				<span className="text-zinc-400 line-through">100% token rate</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2">
				<span className="font-semibold text-zinc-100">
					Official 24h Batch API
				</span>
				<span className="font-semibold text-emerald-400">
					50% token discount
				</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2 text-zinc-300">
				<span>Bad-file quarantine</span>
				<span className="text-emerald-400">1 isolated · 999 submitted ✓</span>
			</div>
		</div>
	</div>
);

export const CaseSmokeGateVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-5 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800 pb-2.5 text-[11px] text-zinc-400">
			<span>AQVEN Cost &amp; Quality Gate</span>
			<span className="text-emerald-400">total spent: $0.0014</span>
		</div>
		<div className="space-y-2.5 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2.5">
				<span>1. aqven probe validate</span>
				<span className="text-emerald-400">0 calls &middot; $0.00 ✓</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2.5">
				<span>2. aqven probe test --chaos 1</span>
				<span className="text-emerald-400">mock &middot; $0.00 ✓</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5">
				<span className="font-semibold text-zinc-100">
					3. Smoke run (--smoke 3)
				</span>
				<span className="font-semibold text-emerald-400">
					3/3 &middot; $0.0014 &middot; Accepted ✓
				</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-900/60 px-3 py-2 text-zinc-300">
				<span>4. Full dataset &amp; 10&times; stabilize</span>
				<span className="text-violet-300">Unlocked &rarr;</span>
			</div>
		</div>
	</div>
);

export const RoadmapCompareVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-5 font-mono text-xs text-zinc-100">
		<div className="mb-3.5 flex items-center justify-between border-b border-zinc-800 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				Compare runs &middot; Base A &rarr; Candidate B
			</span>
			<span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
				Check flips: 0
			</span>
		</div>
		<div className="mb-3.5 grid grid-cols-2 gap-2.5">
			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-3">
				<div className="text-[11px] text-zinc-400">Coverage A &rarr; B</div>
				<div className="mt-1 text-base font-semibold text-zinc-50">
					8/10 &rarr; 10/10
				</div>
				<div className="mt-1 text-[11px] text-emerald-400">&uarr; +2 items</div>
			</div>
			<div className="rounded-lg border border-zinc-800 bg-[#14161d] p-3">
				<div className="text-[11px] text-zinc-400">Saved re-check cost</div>
				<div className="mt-1 text-base font-semibold text-zinc-50">$0.00</div>
				<div className="mt-1 text-[11px] text-emerald-400">0 new API calls</div>
			</div>
		</div>
		<div className="divide-y divide-zinc-800/80 rounded-lg border border-zinc-800 bg-[#14161d] px-3 text-[11px]">
			<div className="flex items-center justify-between py-2">
				<span className="text-zinc-400">matched</span>
				<span>8 &rarr; 10</span>
				<span className="text-emerald-400">&uarr; +2</span>
			</div>
			<div className="flex items-center justify-between py-2">
				<span className="text-zinc-400">missing</span>
				<span>2 &rarr; 0</span>
				<span className="text-emerald-400">&darr; -2</span>
			</div>
			<div className="flex items-center justify-between py-2">
				<span className="text-zinc-400">incident-clusters</span>
				<span>6 &rarr; 5</span>
				<span className="text-zinc-300">exact 5 groups</span>
			</div>
		</div>
	</div>
);

export const PhotoPdfFallbackVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				Photo &amp; PDF Classification · 340 files
			</span>
			<span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
				339 classified · 1 review
			</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="truncate text-zinc-200">
					room-suite-04.jpg &middot; exterior/pool
				</span>
				<span className="shrink-0 text-emerald-400">primary VLM ✓</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
				<span className="truncate text-zinc-100">
					spa-treatment-19.jpg &middot; safety-filtered
				</span>
				<span className="shrink-0 font-semibold text-emerald-400">
					backup VLM rescued ✓
				</span>
			</div>
			<div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
				<span className="truncate text-zinc-200">
					scan-088-blurry.pdf &middot; low confidence
				</span>
				<span className="shrink-0 text-amber-300">paused for human click</span>
			</div>
		</div>
	</div>
);

export const InvoiceTableCheckVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				price-schedule-2026.pdf · 28 source rows
			</span>
			<span className="text-emerald-400">Checks 3/3 ✓</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Line-item ID completeness</span>
				<span className="font-semibold text-emerald-400">
					28 / 28 rows (0 dropped)
				</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">Currency &amp; unit tuples</span>
				<span className="text-emerald-400">0 duplicate price keys</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span className="text-zinc-300">10-run header consistency</span>
				<span className="text-emerald-400">10 / 10 identical</span>
			</div>
		</div>
	</div>
);

export const MegaPromptSplitVisual = () => (
	<div className="rounded-xl border border-zinc-800 bg-[#0d0e12] p-4 font-mono text-xs text-zinc-100">
		<div className="mb-3 flex items-center justify-between border-b border-zinc-800/90 pb-2.5 text-[11px]">
			<span className="font-semibold text-zinc-200">
				4,000-word mega-prompt &rarr; 3 small steps
			</span>
			<span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-400">
				flash models ✓
			</span>
		</div>
		<div className="space-y-2 text-[11px]">
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span>Step 1 · extract raw mentions</span>
				<span className="text-emerald-400">10 / 10 &middot; $0.0008</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span>Step 2 · group &amp; deduplicate</span>
				<span className="text-emerald-400">10 / 10 &middot; $0.0011</span>
			</div>
			<div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-[#14161d] px-3 py-2">
				<span>Step 3 · verify against source quotes</span>
				<span className="text-emerald-400">10 / 10 &middot; $0.0007</span>
			</div>
		</div>
	</div>
);
