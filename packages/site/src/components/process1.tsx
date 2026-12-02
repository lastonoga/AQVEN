import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Asterisk, CornerDownRight } from "lucide-react";
import type React from "react";

export interface Process1Step {
	readonly step: string;
	readonly title: string;
	readonly description: string;
	readonly visual?: React.ReactNode;
}

interface Process1Props {
	readonly className?: string;
	readonly heading: string;
	readonly description: string;
	readonly ctaText: string;
	readonly ctaHref: string;
	readonly steps: readonly Process1Step[];
}

export const Process1 = ({
	className,
	heading,
	description,
	ctaText,
	ctaHref,
	steps,
}: Process1Props) => {
	return (
		<section className={cn("py-20 lg:py-28", className)}>
			<div className="container mx-auto px-6">
				<div className="mx-auto grid max-w-6xl grid-cols-1 gap-8 lg:grid-cols-6 lg:gap-16">
					<div className="top-20 col-span-2 h-fit space-y-5 lg:sticky">
						<div className="relative inline-flex items-start gap-2 text-4xl font-semibold tracking-tight lg:text-5xl">
							<h2>{heading}</h2>
							<Asterisk
								className="mt-1 size-6 shrink-0 text-brand lg:size-8"
								aria-hidden="true"
							/>
						</div>
						<p className="text-base leading-relaxed text-muted-foreground">
							{description}
						</p>
						<Button
							variant="ghost"
							asChild
							className="-ml-3 inline-flex items-center gap-2 whitespace-nowrap"
						>
							<a href={ctaHref}>
								<CornerDownRight
									className="size-4 text-brand"
									aria-hidden="true"
								/>
								{ctaText}
							</a>
						</Button>
					</div>
					<ul className="relative col-span-4 w-full">
						{steps.map((step) => (
							<li
								key={step.step}
								className="relative flex flex-col justify-between gap-6 border-t border-border py-8 md:flex-row lg:py-10"
							>
								<div className="flex size-11 shrink-0 items-center justify-center rounded-md bg-muted font-mono text-sm font-semibold text-foreground">
									{step.step}
								</div>
								<div className="flex flex-1 flex-col gap-3">
									<h3 className="text-xl font-semibold tracking-tight lg:text-2xl">
										{step.title}
									</h3>
									<p className="text-sm leading-relaxed text-muted-foreground">
										{step.description}
									</p>
									{step.visual ? (
										<div className="pt-1">{step.visual}</div>
									) : null}
								</div>
							</li>
						))}
					</ul>
				</div>
			</div>
		</section>
	);
};
