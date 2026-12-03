import {
	ScreenshotPlaceholder,
	type ScreenshotPlaceholderProps,
	StudioScreenshot,
	type StudioScreenshotProps,
} from "@/components/landing/screenshot-placeholder";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { CornerDownRight } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";

export interface Process2Step {
	readonly step: string;
	readonly title: string;
	readonly description: string;
	readonly visual?: ReactNode;
	readonly screenshot?: StudioScreenshotProps;
	readonly placeholder?: ScreenshotPlaceholderProps;
}

export interface Process2Props {
	id?: string;
	className?: string;
	heading: string;
	description: string;
	ctaText: string;
	ctaUrl: string;
	steps: readonly Process2Step[];
}

const Process2 = ({
	id,
	className,
	heading,
	description,
	ctaText,
	ctaUrl,
	steps,
}: Process2Props) => {
	const [active, setActive] = useState(0);
	const current = steps[active] ?? steps[0];

	return (
		<section id={id} className={cn("scroll-mt-20 py-24 lg:py-32", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="grid grid-cols-1 gap-10 lg:grid-cols-12 lg:gap-16">
					<div className="h-fit space-y-6 lg:sticky lg:top-28 lg:col-span-5">
						<div className="space-y-3">
							<h2 className="text-4xl font-semibold tracking-tight text-balance text-foreground lg:text-5xl">
								{heading}
							</h2>
							<p className="text-base leading-relaxed text-muted-foreground">
								{description}
							</p>
						</div>

						{current && (
							<div>
								{current.visual ? (
									current.visual
								) : (
									<div className="overflow-hidden rounded-xl border border-border bg-card">
										{current.screenshot ? (
											<StudioScreenshot
												{...current.screenshot}
												className="rounded-none border-0 shadow-none"
											/>
										) : current.placeholder ? (
											<ScreenshotPlaceholder
												{...current.placeholder}
												aspectClassName="aspect-[16/10]"
												className="rounded-none border-0"
											/>
										) : null}
									</div>
								)}
							</div>
						)}

						<Button
							variant="ghost"
							className="px-0 text-foreground hover:bg-transparent hover:text-brand"
							asChild
						>
							<a href={ctaUrl} className="inline-flex items-center gap-2">
								<CornerDownRight
									className="size-4 text-brand"
									aria-hidden="true"
								/>
								<span>{ctaText}</span>
							</a>
						</Button>
					</div>

					<ul className="divide-y divide-border lg:col-span-7 lg:pl-6">
						{steps.map((step, index) => {
							const isSelected = index === active;
							return (
								<li
									key={step.step}
									onMouseEnter={() => setActive(index)}
									onClick={() => setActive(index)}
									className={cn(
										"cursor-pointer py-10 transition-colors first:pt-2 lg:py-14 lg:first:pt-4",
										isSelected ? "opacity-100" : "opacity-75 hover:opacity-100",
									)}
								>
									<div className="flex flex-col gap-6">
										<span
											className={cn(
												"font-mono text-6xl font-semibold tracking-tighter transition-colors lg:text-7xl",
												isSelected ? "text-brand" : "text-muted-foreground/45",
											)}
										>
											{step.step}
										</span>
										<div className="space-y-2.5">
											<h3 className="text-2xl font-semibold tracking-tight text-foreground lg:text-3xl">
												{step.title}
											</h3>
											<p className="max-w-xl text-base leading-relaxed text-muted-foreground">
												{step.description}
											</p>
										</div>
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			</div>
		</section>
	);
};

export { Process2 };
