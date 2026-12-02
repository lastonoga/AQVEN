import {
	StudioAnyDataVisual,
	StudioRepSquaresVisual,
	StudioTraceResumeVisual,
} from "@/components/landing/visuals";
import { cn } from "@/lib/utils";
import {
	Check,
	Layers,
	Play,
	Repeat,
	ShieldCheck,
	Sparkles,
} from "lucide-react";

interface Feature101Props {
	readonly className?: string;
}

export const Feature101 = ({ className }: Feature101Props) => {
	return (
		<section className={cn("bg-background-subtle py-20 lg:py-24", className)}>
			<div className="container mx-auto px-6">
				<div className="mx-auto flex max-w-2xl flex-col justify-center gap-3 text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-5xl">
						See what happened. Never guess.
					</h2>
					<p className="text-base text-muted-foreground lg:text-lg">
						Local Studio shows every prompt, reply, cost, and unstable record in
						your browser.
					</p>
				</div>

				<div className="mx-auto mt-14 grid max-w-6xl gap-4 md:grid-cols-2 lg:grid-cols-3">
					{/* Primary Bento tile (2x2) — 10-Run Stability RepSquares */}
					<div className="flex flex-col justify-between gap-6 rounded-xl border border-border bg-card p-7 md:col-span-2 lg:row-span-2">
						<div>
							<Repeat
								className="mb-5 size-8 text-brand"
								strokeWidth={1.6}
								aria-hidden="true"
							/>
							<h3 className="mb-1.5 text-2xl font-semibold tracking-tight">
								Spot flaky items across 10 runs
							</h3>
							<p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
								Run the exact same input 10 times in a row. See which records
								stay solid and which ones flip answers.
							</p>
						</div>
						<StudioRepSquaresVisual />
					</div>

					{/* Dark Terminal Tile — $0 Offline Validation */}
					<div className="flex flex-col justify-between gap-5 rounded-xl border border-zinc-800 bg-surface-dark p-7 text-zinc-100">
						<ShieldCheck
							className="size-8 text-brand"
							strokeWidth={1.6}
							aria-hidden="true"
						/>
						<div className="space-y-3">
							<div>
								<h3 className="mb-1 text-lg font-semibold text-zinc-50">
									Catch broken wiring for $0
								</h3>
								<p className="text-sm text-zinc-400">
									Static checks and mock runs catch bad schemas before spending
									a token.
								</p>
							</div>
							<div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
								{["prompt vars", "strict schema", "allowed IDs"].map((pill) => (
									<span
										key={pill}
										className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-300"
									>
										<Check className="size-3" aria-hidden="true" /> {pill}
									</span>
								))}
							</div>
						</div>
					</div>

					{/* Tinted Tile — Any Data Type & Modality */}
					<div className="flex flex-col justify-between gap-5 rounded-xl border border-brand-border bg-brand-soft/45 p-7">
						<Sparkles
							className="size-8 text-brand"
							strokeWidth={1.6}
							aria-hidden="true"
						/>
						<div>
							<h3 className="mb-1 text-lg font-semibold">
								Any data type, even images
							</h3>
							<p className="text-sm text-muted-foreground">
								Match text, JSON, PDFs, or photos with your own custom
								comparison functions.
							</p>
						</div>
						<StudioAnyDataVisual />
					</div>

					{/* Compact Tile — Built on VoltAgent */}
					<div className="flex flex-col justify-between gap-5 rounded-xl border border-border bg-card p-7">
						<Layers
							className="size-8 text-brand"
							strokeWidth={1.6}
							aria-hidden="true"
						/>
						<div>
							<h3 className="mb-1 text-lg font-semibold">Built on VoltAgent</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Uses VoltAgent for LLM routing, checkpoints, and built-in PII
								and prompt-injection guardrails. Override anything in
								TypeScript.
							</p>
						</div>
					</div>

					{/* Wide Bottom Tile (2 cols) — Step Trace & Resume */}
					<div className="flex flex-col justify-between gap-6 rounded-xl border border-border bg-card p-7 lg:col-span-2 lg:grid lg:grid-cols-2 lg:items-center">
						<div className="space-y-2">
							<Play
								className="mb-3 size-8 text-brand"
								strokeWidth={1.6}
								aria-hidden="true"
							/>
							<h3 className="text-xl font-semibold tracking-tight">
								Trace any mistake and resume from there
							</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Open the exact prompt and raw reply, fix one step, and resume
								without re-paying earlier steps.
							</p>
						</div>
						<StudioTraceResumeVisual />
					</div>
				</div>
			</div>
		</section>
	);
};
