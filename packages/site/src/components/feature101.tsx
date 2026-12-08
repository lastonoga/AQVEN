import {
	StudioAnyDataVisual,
	StudioRepSquaresVisual,
	StudioTraceResumeVisual,
	StudioValidationVisual,
} from "@/components/landing/visuals";
import { cn } from "@/lib/utils";
import { Layers, Play, Repeat, ShieldCheck, Sparkles } from "lucide-react";

interface Feature101Props {
	readonly className?: string;
}

export const Feature101 = ({ className }: Feature101Props) => {
	return (
		<section className={cn("bg-background-subtle py-18 lg:py-24", className)}>
			<div className="container mx-auto px-6">
				<div className="mx-auto flex max-w-2xl flex-col justify-center gap-3 text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl lg:text-5xl">
						Spot what went wrong in ten seconds
					</h2>
					<p className="text-base text-balance text-muted-foreground lg:text-lg">
						Everything stored in your local .aqven folder renders live in your
						browser as tests run.
					</p>
				</div>

				<div className="mx-auto mt-12 grid max-w-6xl gap-4 md:grid-cols-2 lg:grid-cols-3">
					{/* Primary Bento tile (2x2): 10-run consistency */}
					<div className="flex flex-col gap-5 rounded-xl border border-border bg-card p-7 md:col-span-2 lg:row-span-2">
						<div>
							<Repeat
								className="mb-4 size-7 text-brand"
								strokeWidth={1.7}
								aria-hidden="true"
							/>
							<h3 className="mb-1.5 text-2xl font-semibold tracking-tight">
								See which exact inputs flip across 10 repeated runs
							</h3>
							<p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
								Run the exact same examples 10 times in a row. See right away
								that 5 of 6 items stay consistent while 1 of 6 flips answers,
								then open the flipping record directly.
							</p>
						</div>
						<StudioRepSquaresVisual />
						<div className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/8 p-4 font-mono text-xs">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-semibold text-foreground">
									Selected flipping row · ticket-112
								</span>
								<span className="text-amber-700 dark:text-amber-400">
									3 of 10 runs differed
								</span>
							</div>
							<div className="grid gap-2.5 sm:grid-cols-2">
								<div className="rounded-md border border-border bg-card p-3 text-[11px]">
									<div className="text-muted-foreground">
										Runs 1, 2, 4, 5, 7, 8, 9
									</div>
									<div className="mt-1 font-semibold text-emerald-700 dark:text-emerald-400">
										priority: &quot;urgent&quot;
									</div>
									<div className="mt-1 text-muted-foreground">
										Matched outage keyword in body
									</div>
								</div>
								<div className="rounded-md border border-amber-500/30 bg-card p-3 text-[11px]">
									<div className="text-muted-foreground">Runs 3, 6, 10</div>
									<div className="mt-1 font-semibold text-amber-700 dark:text-amber-400">
										priority: &quot;normal&quot;
									</div>
									<div className="mt-1 text-muted-foreground">
										Ambiguous tier fallback rule
									</div>
								</div>
							</div>
						</div>
					</div>

					{/* Card 2: $0.00 offline setup checks (cohesive card surface) */}
					<div className="flex flex-col justify-between gap-5 rounded-xl border border-border bg-card p-7">
						<div>
							<ShieldCheck
								className="mb-4 size-7 text-brand"
								strokeWidth={1.7}
								aria-hidden="true"
							/>
							<h3 className="mb-1 text-lg font-semibold">
								Catch broken setup for $0.00 before calling an API
							</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Offline checks and mock runs verify template variables, data
								contracts, and allowed IDs before spending a cent.
							</p>
						</div>
						<StudioValidationVisual />
					</div>

					{/* Tinted Tile: Inline media & structured data preview */}
					<div className="flex flex-col justify-between gap-5 rounded-xl border border-brand-border bg-brand-soft/40 p-7">
						<div>
							<Sparkles
								className="mb-4 size-7 text-brand"
								strokeWidth={1.7}
								aria-hidden="true"
							/>
							<h3 className="mb-1 text-lg font-semibold">
								Preview images, PDFs, and structured tables inline
							</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Inspect photos, scanned PDFs, JSON payloads, and text side by
								side with the model output and your custom comparison scores.
							</p>
						</div>
						<StudioAnyDataVisual />
					</div>

					{/* Compact Tile: VoltAgent & local SQLite */}
					<div className="flex flex-col justify-between gap-5 rounded-xl border border-border bg-card p-7">
						<div>
							<Layers
								className="mb-4 size-7 text-brand"
								strokeWidth={1.7}
								aria-hidden="true"
							/>
							<h3 className="mb-1 text-lg font-semibold">
								Built on VoltAgent with local SQLite history
							</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Every run, token count, and checkpoint stays inside a local
								SQLite database on your machine with VoltAgent model routing and
								safety checks.
							</p>
						</div>
					</div>

					{/* Wide Bottom Tile (2 cols): Step inspection & checkpoint restart */}
					<div className="flex flex-col justify-between gap-6 rounded-xl border border-border bg-card p-7 lg:col-span-2 lg:grid lg:grid-cols-2 lg:items-center">
						<div className="space-y-2">
							<Play
								className="mb-3 size-7 text-brand"
								strokeWidth={1.7}
								aria-hidden="true"
							/>
							<h3 className="text-xl font-semibold tracking-tight">
								Open any failed step, inspect the raw reply, and restart from
								there
							</h3>
							<p className="text-sm leading-relaxed text-muted-foreground">
								Read the exact rendered prompt and model reply on the failing
								step, fix the rule, and resume without re-paying for earlier
								steps.
							</p>
						</div>
						<StudioTraceResumeVisual />
					</div>
				</div>
			</div>
		</section>
	);
};
