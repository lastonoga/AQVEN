import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";

export interface Timeline3Item {
	id: string;
	eyebrow: string;
	title: string;
	description: string;
	points?: readonly string[];
	link?: {
		text: string;
		url: string;
	};
	media: ReactNode;
}

export interface Timeline3Props {
	className?: string;
	heading: string;
	description: string;
	buttons?: {
		primary?: {
			text: string;
			url: string;
		};
		secondary?: {
			text: string;
			url: string;
		};
	};
	items: readonly Timeline3Item[];
}

const Timeline3 = ({
	className,
	heading,
	description,
	buttons,
	items,
}: Timeline3Props) => {
	return (
		<section className={cn("py-20 lg:py-28", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				<div className="relative grid gap-14 lg:grid-cols-12 lg:gap-16">
					<div className="h-fit lg:sticky lg:top-28 lg:col-span-5">
						<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
							{heading}
						</h2>
						<p className="mt-4 text-base leading-relaxed text-muted-foreground md:text-lg">
							{description}
						</p>
						{buttons && (buttons.primary || buttons.secondary) && (
							<div className="mt-8 flex flex-col gap-3 sm:flex-row">
								{buttons.primary && (
									<Button className="gap-2" size="lg" asChild>
										<a href={buttons.primary.url}>
											{buttons.primary.text}
											<ArrowRight className="size-4" />
										</a>
									</Button>
								)}
								{buttons.secondary && (
									<Button variant="outline" size="lg" asChild>
										<a href={buttons.secondary.url}>{buttons.secondary.text}</a>
									</Button>
								)}
							</div>
						)}
					</div>
					<div className="flex flex-col gap-10 lg:col-span-7">
						{items.map((item) => (
							<article
								key={item.id}
								id={item.id}
								className="scroll-mt-24 overflow-hidden rounded-2xl border border-border bg-card p-3"
							>
								{item.media}
								<div className="p-5 sm:p-6">
									<p className="font-mono text-xs font-medium tracking-wider text-brand uppercase">
										{item.eyebrow}
									</p>
									<h3 className="mt-2 text-2xl font-semibold tracking-tight text-foreground">
										{item.title}
									</h3>
									<p className="mt-2 text-sm leading-relaxed text-muted-foreground sm:text-base">
										{item.description}
									</p>
									{item.points && item.points.length > 0 && (
										<ul className="mt-4 space-y-1.5 text-sm leading-relaxed text-foreground/90">
											{item.points.map((point) => (
												<li key={point} className="flex items-start gap-2.5">
													<span
														className="mt-2 size-1 shrink-0 rounded-full bg-brand"
														aria-hidden="true"
													/>
													<span>{point}</span>
												</li>
											))}
										</ul>
									)}
									{item.link && (
										<a
											href={item.link.url}
											className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium text-foreground transition-colors hover:text-brand"
										>
											{item.link.text}
											<ArrowRight className="size-3.5" aria-hidden="true" />
										</a>
									)}
								</div>
							</article>
						))}
					</div>
				</div>
			</div>
		</section>
	);
};

export { Timeline3 };
