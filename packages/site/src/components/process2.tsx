import {
	ScreenshotPlaceholder,
	type ScreenshotPlaceholderProps,
	StudioScreenshot,
	type StudioScreenshotProps,
} from "@/components/landing/screenshot-placeholder";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight, CornerDownRight } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

export interface Process2Step {
	readonly step: string;
	readonly title: string;
	readonly description: string;
	readonly link?: {
		readonly text: string;
		readonly url: string;
	};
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
	const itemRefs = useRef<Array<HTMLLIElement | null>>([]);
	const current = steps[active] ?? steps[0];

	useEffect(() => {
		if (typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const idxAttr = (entry.target as HTMLElement).dataset.stepIndex;
					const idx = idxAttr !== undefined ? Number(idxAttr) : Number.NaN;
					if (Number.isInteger(idx) && idx >= 0) {
						setActive(idx);
					}
				}
			},
			{ rootMargin: "-25% 0px -50% 0px", threshold: 0.1 },
		);
		for (const el of itemRefs.current) {
			if (el) observer.observe(el);
		}
		return () => observer.disconnect();
	}, []);

	return (
		<section id={id} className={cn("scroll-mt-20 py-20 lg:py-28", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="grid grid-cols-1 gap-10 lg:grid-cols-12 lg:gap-16">
					<div className="h-fit space-y-6 lg:sticky lg:top-24 lg:col-span-5">
						<div className="space-y-3">
							<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl lg:text-5xl">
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
									ref={(el) => {
										itemRefs.current[index] = el;
									}}
									data-step-index={index}
									onMouseEnter={() => setActive(index)}
									onClick={() => setActive(index)}
									onKeyDown={(event) => {
										if (event.key === "Enter" || event.key === " ") {
											event.preventDefault();
											setActive(index);
										}
									}}
									className="cursor-pointer py-8 first:pt-2 lg:py-11 lg:first:pt-2"
								>
									<div
										className={cn(
											"flex flex-col gap-4 border-l-2 pl-5 transition-colors",
											isSelected
												? "border-brand"
												: "border-transparent hover:border-border",
										)}
									>
										<span
											className={cn(
												"font-mono text-4xl font-semibold tracking-tighter transition-colors lg:text-5xl",
												isSelected ? "text-brand" : "text-muted-foreground/60",
											)}
										>
											{step.step}
										</span>
										<div className="space-y-2.5">
											<h3 className="text-xl font-semibold tracking-tight text-foreground lg:text-2xl">
												{step.title}
											</h3>
											<p className="max-w-xl text-base leading-relaxed text-foreground/80">
												{step.description}
											</p>
											{step.link && (
												<a
													href={step.link.url}
													onClick={(event) => event.stopPropagation()}
													className="inline-flex items-center gap-1.5 pt-1 text-sm font-medium text-foreground transition-colors hover:text-brand"
												>
													<span>{step.link.text}</span>
													<ArrowRight
														className="size-3.5 text-brand"
														aria-hidden="true"
													/>
												</a>
											)}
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
