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
		<section className={cn("py-20 lg:py-24", className)}>
			<div className="container mx-auto px-6">
				<div className="mx-auto flex max-w-3xl flex-col gap-4 text-center">
					<h2 className="text-3xl font-semibold tracking-tight text-balance md:text-5xl">
						{heading}
					</h2>
					{description ? (
						<p className="text-base text-muted-foreground lg:text-lg">
							{description}
						</p>
					) : null}
				</div>
				<div className="mx-auto mt-14 grid max-w-5xl gap-8 lg:grid-cols-2 lg:gap-0">
					<div className="flex flex-col gap-6 rounded-2xl bg-muted p-6 lg:rounded-r-none lg:p-10">
						<h3 className="text-xl font-semibold tracking-tight text-muted-foreground">
							{legacyTitle}
						</h3>
						{legacyVisual}
						<ul className="space-y-3">
							{legacyFeatures.map((feature, idx) => (
								<React.Fragment key={feature.text}>
									<li className="flex items-start gap-2.5 text-sm text-muted-foreground">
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
					<div className="flex flex-col gap-6 rounded-2xl border border-border bg-card p-6 lg:rounded-l-none lg:border-l-0 lg:p-10">
						<h3 className="text-xl font-semibold tracking-tight">
							{signalTitle}
						</h3>
						{signalVisual}
						<ul className="space-y-3">
							{signalFeatures.map((feature, idx) => (
								<React.Fragment key={feature.text}>
									<li className="flex items-start gap-2.5 text-sm text-foreground">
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
