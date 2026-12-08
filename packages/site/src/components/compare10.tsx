import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import { Check, X } from "lucide-react";
import React from "react";

export interface Compare10Item {
	readonly text: string;
}

interface Compare10Props {
	readonly className?: string;
	readonly heading: React.ReactNode;
	readonly description?: React.ReactNode;
	readonly legacyTitle: string;
	readonly signalTitle: string;
	readonly legacyFeatures: readonly Compare10Item[];
	readonly signalFeatures: readonly Compare10Item[];
	readonly legacyVisual?: React.ReactNode;
	readonly signalVisual?: React.ReactNode;
}

export const Compare10 = ({
	className,
	heading,
	description,
	legacyTitle,
	signalTitle,
	legacyFeatures,
	signalFeatures,
	legacyVisual,
	signalVisual,
}: Compare10Props) => {
	return (
		<section className={cn("py-18 lg:py-24", className)}>
			<div className="container mx-auto px-6">
				<div className="mx-auto flex max-w-3xl flex-col gap-3.5 text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-4xl lg:text-5xl">
						{heading}
					</h2>
					{description ? (
						<p className="text-base leading-relaxed text-balance text-muted-foreground lg:text-lg">
							{description}
						</p>
					) : null}
				</div>
				<div className="mx-auto mt-12 grid max-w-5xl overflow-hidden rounded-2xl border border-border bg-card shadow-2xs lg:grid-cols-2 lg:divide-x lg:divide-border">
					<div className="flex flex-col gap-6 border-b border-border bg-muted/50 p-6 lg:border-b-0 lg:p-9">
						<div className="flex items-center justify-between gap-3">
							<h3 className="text-lg font-semibold tracking-tight text-muted-foreground lg:text-xl">
								{legacyTitle}
							</h3>
							<span className="shrink-0 rounded-full border border-border bg-background px-2.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
								Before
							</span>
						</div>
						{legacyVisual}
						<ul className="space-y-3">
							{legacyFeatures.map((feature, idx) => (
								<React.Fragment key={feature.text}>
									<li className="flex items-start gap-2.5 text-sm leading-relaxed text-muted-foreground">
										<X
											className="mt-0.5 size-4 shrink-0 text-destructive"
											aria-hidden="true"
										/>
										<span>{feature.text}</span>
									</li>
									{idx !== legacyFeatures.length - 1 && <Separator />}
								</React.Fragment>
							))}
						</ul>
					</div>
					<div className="flex flex-col gap-6 bg-card p-6 lg:p-9">
						<div className="flex items-center justify-between gap-3">
							<h3 className="text-lg font-semibold tracking-tight text-foreground lg:text-xl">
								{signalTitle}
							</h3>
							<span className="shrink-0 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
								With AQVEN
							</span>
						</div>
						{signalVisual}
						<ul className="space-y-3">
							{signalFeatures.map((feature, idx) => (
								<React.Fragment key={feature.text}>
									<li className="flex items-start gap-2.5 text-sm leading-relaxed text-foreground">
										<Check
											className="mt-0.5 size-4 shrink-0 text-emerald-600"
											aria-hidden="true"
										/>
										<span>{feature.text}</span>
									</li>
									{idx !== signalFeatures.length - 1 && <Separator />}
								</React.Fragment>
							))}
						</ul>
					</div>
				</div>
			</div>
		</section>
	);
};
