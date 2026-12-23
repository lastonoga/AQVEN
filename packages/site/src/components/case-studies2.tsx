import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

export interface CaseStudies2Act {
	readonly step: string;
	readonly badge: string;
	readonly badgeTone?: "neutral" | "warning" | "success";
	readonly title: string;
	readonly description: string;
	readonly visual: ReactNode;
}

export interface CaseStudies2Pill {
	readonly label: string;
	readonly highlight?: boolean;
}

export interface CaseStudies2Props {
	readonly id?: string;
	readonly className?: string;
	readonly eyebrow?: string;
	readonly heading: string;
	readonly description?: string;
	readonly workloadLabel: string;
	readonly workloadText: string;
	readonly pills: readonly CaseStudies2Pill[];
	readonly acts: readonly CaseStudies2Act[];
}

const BADGE_TONE_CLASSES: Record<
	NonNullable<CaseStudies2Act["badgeTone"]>,
	string
> = {
	neutral: "border-border bg-background-subtle text-foreground",
	warning:
		"border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300",
	success:
		"border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
};

export const CaseStudies2 = ({
	id,
	className,
	eyebrow,
	heading,
	description,
	workloadLabel,
	workloadText,
	pills,
	acts,
}: CaseStudies2Props) => {
	return (
		<section id={id} className={cn("scroll-mt-20 py-20 lg:py-26", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="mx-auto flex max-w-3xl flex-col gap-3.5 text-center">
					{eyebrow && (
						<p className="font-mono text-xs font-medium tracking-wider text-brand uppercase">
							{eyebrow}
						</p>
					)}
					<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl lg:text-5xl">
						{heading}
					</h2>
					{description && (
						<p className="text-base leading-relaxed text-balance text-muted-foreground lg:text-lg">
							{description}
						</p>
					)}
				</div>

				<div className="mt-12 overflow-hidden rounded-2xl border border-border bg-card shadow-2xs">
					<div className="flex flex-col gap-3 border-b border-border bg-muted/35 px-6 py-4 lg:flex-row lg:items-center lg:justify-between lg:px-8">
						<div className="flex flex-wrap items-center gap-2.5 text-sm">
							<span className="rounded-md border border-brand/30 bg-brand-soft px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-brand uppercase">
								{workloadLabel}
							</span>
							<span className="font-medium text-foreground">
								{workloadText}
							</span>
						</div>
						<div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
							{pills.map((pill) => (
								<span
									key={pill.label}
									className={cn(
										"rounded-md border px-2.5 py-1 whitespace-nowrap",
										pill.highlight
											? "border-emerald-500/35 bg-emerald-500/12 font-semibold text-emerald-700 dark:text-emerald-300"
											: "border-border bg-background-subtle text-muted-foreground",
									)}
								>
									{pill.label}
								</span>
							))}
						</div>
					</div>

					<ol className="grid divide-y divide-border lg:grid-cols-3 lg:divide-x lg:divide-y-0">
						{acts.map((act) => {
							const tone = act.badgeTone ?? "neutral";
							return (
								<li
									key={act.step}
									className="flex flex-col justify-between gap-6 p-6 sm:p-7 lg:p-8"
								>
									<div className="space-y-3">
										<div className="flex items-center justify-between gap-2">
											<span className="font-mono text-xs font-semibold tracking-wider text-muted-foreground uppercase">
												{act.step}
											</span>
											<span
												className={cn(
													"rounded-md border px-2 py-0.5 font-mono text-xs font-semibold whitespace-nowrap tabular-nums",
													BADGE_TONE_CLASSES[tone],
												)}
											>
												{act.badge}
											</span>
										</div>
										<h3 className="text-lg font-semibold tracking-tight text-balance text-foreground">
											{act.title}
										</h3>
										<p className="text-sm leading-relaxed text-muted-foreground">
											{act.description}
										</p>
									</div>

									<div>{act.visual}</div>
								</li>
							);
						})}
					</ol>
				</div>
			</div>
		</section>
	);
};
