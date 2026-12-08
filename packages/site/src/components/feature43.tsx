import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight, Layers } from "lucide-react";
import type { ReactNode } from "react";

export interface Feature43Item {
	eyebrow?: string;
	heading: string;
	description: string;
	secondary?: string;
	link?: {
		readonly text: string;
		readonly url: string;
	};
	icon: ReactNode;
}

export interface Feature43Props {
	id?: string;
	title?: string;
	description?: string;
	features: readonly Feature43Item[];
	buttonText?: string;
	buttonUrl?: string;
	className?: string;
}

const Feature43 = ({
	id,
	title,
	description,
	features,
	buttonText,
	buttonUrl,
	className,
}: Feature43Props) => {
	const fillSixthSlot =
		features.length === 5 && Boolean(buttonUrl && buttonText);

	return (
		<section id={id} className={cn("scroll-mt-20 py-18 lg:py-24", className)}>
			<div className="container mx-auto max-w-6xl px-6">
				{(title || description) && (
					<div className="mb-12 max-w-2xl space-y-3">
						{title && (
							<h2 className="text-3xl font-semibold tracking-tight text-balance text-foreground md:text-4xl">
								{title}
							</h2>
						)}
						{description && (
							<p className="text-base leading-relaxed text-muted-foreground">
								{description}
							</p>
						)}
					</div>
				)}
				<div className="grid gap-10 md:grid-cols-2 lg:grid-cols-3">
					{features.map((feature) => (
						<div
							key={feature.heading}
							className="flex flex-col border-t border-border pt-6"
						>
							<div className="mb-5 flex items-center gap-3">
								<div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-foreground shadow-2xs">
									{feature.icon}
								</div>
								{feature.eyebrow && (
									<span className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">
										{feature.eyebrow}
									</span>
								)}
							</div>
							<h3 className="mb-2 text-lg font-semibold tracking-tight text-foreground">
								{feature.link ? (
									<a
										href={feature.link.url}
										className="transition-colors hover:text-brand"
									>
										{feature.heading}
									</a>
								) : (
									feature.heading
								)}
							</h3>
							<p className="text-sm leading-relaxed text-foreground/90">
								{feature.description}
							</p>
							{feature.secondary && (
								<p className="mt-3 text-sm leading-relaxed text-muted-foreground">
									{feature.secondary}
								</p>
							)}
							{feature.link && (
								<a
									href={feature.link.url}
									className="mt-auto inline-flex items-center gap-1.5 pt-4 text-sm font-medium text-foreground transition-colors hover:text-brand"
								>
									<span>{feature.link.text}</span>
									<ArrowRight
										className="size-3.5 text-brand"
										aria-hidden="true"
									/>
								</a>
							)}
						</div>
					))}

					{fillSixthSlot && buttonUrl && buttonText && (
						<div className="flex flex-col justify-between rounded-2xl border border-dashed border-border bg-background-subtle/75 p-6">
							<div>
								<div className="mb-5 flex items-center gap-3">
									<div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-foreground shadow-2xs">
										<Layers className="size-5 text-brand" aria-hidden="true" />
									</div>
									<span className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">
										Full Walkthrough
									</span>
								</div>
								<h3 className="mb-2 text-lg font-semibold tracking-tight text-foreground">
									See how all five pieces connect
								</h3>
								<p className="text-sm leading-relaxed text-muted-foreground">
									Walk through the complete workflow from your first 3-item
									agent test to overnight half-price batch execution.
								</p>
							</div>
							<div className="pt-5">
								<Button variant="outline" size="lg" className="w-full" asChild>
									<a href={buttonUrl}>
										{buttonText}
										<ArrowRight className="size-4" aria-hidden="true" />
									</a>
								</Button>
							</div>
						</div>
					)}
				</div>
				{!fillSixthSlot && buttonUrl && buttonText && (
					<div className="mt-12">
						<Button size="lg" variant="outline" asChild>
							<a href={buttonUrl}>{buttonText}</a>
						</Button>
					</div>
				)}
			</div>
		</section>
	);
};

export { Feature43 };
